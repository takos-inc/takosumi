import { assertHostNotBlocked } from "takosumi-contract/reference/host-blocklist";
import {
  appendServerTiming,
  measureServerTiming,
  type ServerTimingBucket,
} from "../../accounts/service/src/server-timing.ts";
import {
  authenticateSharedAuthRequest,
  authenticateSharedAuthWithContentionRetry,
  sharedAuthConfigured,
  type SharedAuthEnvironment,
  type SharedAuthRpc,
} from "../../worker/src/shared_auth_rpc.ts";
import type { PlatformExtensionRoute } from "./platform_extensions.ts";

const basePath = "/api/v1/billing";
const failurePhaseHeader = "x-takosumi-failure-phase";
export const paymentMethodPath = "/account/payment-method";
export const accountPath = "/api/v1/billing/account";
const hostLoginPrefix = `${accountPath}/host-login/`;
const statementPath = `${accountPath}/statement`;
const exportsPath = `${accountPath}/exports`;
const exportUid = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const readPaths = new Set([exportsPath, paymentMethodPath, accountPath, statementPath, basePath, `${basePath}/subscription`, `${basePath}/top-up`]);
const actionPaths = new Set([
  exportsPath, paymentMethodPath,
  `${accountPath}/runner-approve`, `${accountPath}/quote`, `${accountPath}/approve`, `${accountPath}/cancel`,
  basePath,
  `${basePath}/subscription`, `${basePath}/subscription/cancel`,
  `${basePath}/subscription/plan`, `${basePath}/top-up`,
]);
const bodyLimit = 4096;
// Match the existing private identity-RPC budget; body ingestion cannot hold
// the unauthenticated ingress open indefinitely before that RPC starts.
const bodyReadTimeoutMs = 5_000;
// Base documents and their command-free view capture can outlive the ordinary
// financial RPC budget. Keep one finite wait for that original response; never
// retry it. Financial leaves retain their existing deadline.
const viewDispatchTimeoutMs = 120_000;
const financialDispatchTimeoutMs = 40_000;
const safeWorkspace = /^[A-Za-z0-9_.:-]{1,128}$/u;
const safeOperation = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u;
const safePlan = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
type BillingFailurePhase = "preflight" | "auth-unavailable" | "dispatch-nonresponse" |
  "dispatch-rejected" | "dispatch-timeout" | "dispatch-invalid-redirect" | "receiver-returned503";

function exactViewWorkspace(value: unknown): value is string {
  return typeof value === "string" && safeWorkspace.exec(value)?.[0] === value;
}

interface BrowserCertificate {
  readonly clientCertificateSha256: string;
}

// Only the original edge metadata can supply this private hint. Hosted still
// checks enrollment, the session and financial authority independently.
export function stagingCertificate(request: Request, env: SharedAuthEnvironment): BrowserCertificate | undefined {
  if (env.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" || env.TAKOSUMI_ENVIRONMENT !== "staging" ||
    env.TAKOSUMI_SHARED_AUTH_ORIGIN !== "https://app-staging.takosumi.com" ||
    new URL(request.url).origin !== env.TAKOSUMI_SHARED_AUTH_ORIGIN) return undefined;
  const { cf } = request as Request & { readonly cf?: {
    readonly worker?: unknown;
    readonly tlsClientAuth?: {
      readonly certPresented?: unknown;
      readonly certVerified?: unknown;
      readonly certRevoked?: unknown;
      readonly certFingerprintSHA256?: unknown;
    };
  } };
  if (cf?.worker !== undefined || request.headers.has("cf-worker")) return undefined;
  const tls = cf?.tlsClientAuth;
  const fingerprint = tls?.certFingerprintSHA256;
  if (tls?.certPresented !== "1" || tls.certVerified !== "SUCCESS" || tls.certRevoked !== "0" ||
    typeof fingerprint !== "string" || !/^[a-fA-F0-9]{64}$/u.test(fingerprint)) return undefined;
  return Object.freeze({ clientCertificateSha256: fingerprint.toLowerCase() });
}

interface BrowserBillingRpc extends SharedAuthRpc {
  fetchNextPaymentMethod(request: Request, certificate?: BrowserCertificate): Promise<Response>;
  fetchWorkspaceDashboard(
    request: Request,
    session: { readonly authKind: "session"; readonly subject: string },
    certificate?: BrowserCertificate,
  ): Promise<Response>;
}

function response(status: number, code: string, allow?: string): Response {
  return Response.json({ error: code }, {
    status,
    headers: { "cache-control": "private, no-store", ...(allow ? { allow } : {}) },
  });
}

const billingViewText = {
  en: {
    title: "Continue to billing",
    ready: "Your billing view is ready.",
    open: "Open billing in Takoserver Console",
    unconfirmed: "Could not confirm the billing view",
    check: "Return to billing to check the current view.",
    returnToBilling: "Return to billing",
    signInRequired: "Sign in to open billing",
    signInPrompt: "Sign in to return to billing for this Workspace.",
    signIn: "Sign in",
    sessionUnknown: "Could not verify your sign-in",
    sessionHelp: "Try again. If the problem continues, sign in again to return to billing for this workspace.",
    retry: "Try again",
    signInAgain: "Sign in again",
    standaloneTitle: "Manage your Takoserver account",
    standaloneBody: "Billing, payment methods, spending limits, and usage are managed directly in Takoserver.",
    standaloneOpen: "Open Takoserver Account",
  },
  ja: {
    title: "請求画面へ進む",
    ready: "請求画面を開く準備ができました。",
    open: "Takoserver Consoleで請求を開く",
    unconfirmed: "請求画面の準備状況を確認できませんでした",
    check: "請求画面に戻って、現在の状態を確認してください。",
    returnToBilling: "請求画面に戻る",
    signInRequired: "請求画面を開くにはサインインしてください",
    signInPrompt: "サインインすると、このワークスペースの請求画面に戻ります。",
    signIn: "サインイン",
    sessionUnknown: "ログイン状態を確認できませんでした",
    sessionHelp: "再試行しても開けない場合は、ログインし直すとこのワークスペースの請求画面に戻れます。",
    retry: "再試行",
    signInAgain: "ログインし直す",
    standaloneTitle: "Takoserver アカウントを開く",
    standaloneBody: "請求・支払い方法・利用上限・利用量は Takoserver のアカウント画面で直接管理します。",
    standaloneOpen: "Takoserver アカウントを開く",
  },
};
type BillingLanguage = keyof typeof billingViewText;

export interface ParseStandaloneAccountOriginOptions {
  /**
   * Explicit staging-only opt-in to allow `*.workers.dev` standalone account
   * origins. Defaults to `false` (fail-closed) so production and unspecified
   * environments reject `.workers.dev` targets.
   */
  readonly allowWorkersDev?: boolean;
}

export function parseStandaloneAccountOrigin(
  raw: string | undefined,
  requestOrigin: string,
  options?: ParseStandaloneAccountOriginOptions,
): string | undefined | null {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || /[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.origin !== trimmed ||
    parsed.origin === requestOrigin
  ) {
    return null;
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
    return null;
  }
  if (
    options?.allowWorkersDev !== true &&
    (host === "workers.dev" || host.endsWith(".workers.dev"))
  ) {
    return null;
  }
  try {
    assertHostNotBlocked(host, "TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN");
  } catch {
    return null;
  }
  return parsed.origin;
}

function parseAcceptedMediaTypes(acceptHeader: string | null): ReadonlySet<string> {
  const accepted = new Set<string>();
  for (const entry of (acceptHeader ?? "").split(",")) {
    const [rawType = "", ...params] = entry.split(";");
    const mediaType = rawType.trim().toLowerCase();
    if (!mediaType) continue;
    let q = 1;
    for (const param of params) {
      const match = /^q\s*=\s*(1(?:\.0{1,3})?|0(?:\.[0-9]{1,3})?)$/iu.exec(param.trim());
      if (match) q = Number(match[1]);
    }
    if (q > 0) accepted.add(mediaType);
  }
  return accepted;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&#39;");
}

function standaloneAccountHandoffResponse(
  standaloneOrigin: string,
  locale: BillingLanguage,
  wantsJson: boolean,
): Response {
  const accountUrl = `${standaloneOrigin}/account`;
  if (wantsJson) {
    return Response.json(
      { kind: "takosumi.account-handoff@v1", accountUrl },
      {
        status: 200,
        headers: {
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        },
      },
    );
  }
  const text = billingViewText[locale];
  const escaped = escapeHtmlAttr(accountUrl);
  return new Response(
    `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${text.standaloneTitle}</title><style>body{margin:0;padding:1.25rem;background:#f4f7fa;color:#17212b;font:1rem/1.6 system-ui,sans-serif}main{max-width:32rem;margin:8vh auto;padding:clamp(1.25rem,5vw,2rem);background:#fff;border:1px solid #d6dee7;border-radius:1rem}h1{font-size:1.5rem;margin:0}p{margin:1rem 0 1.5rem}a{display:block;padding:.8rem;text-align:center;text-decoration:none;background:#1657c5;color:#fff;font-weight:650;border-radius:.5rem}a:focus-visible{outline:3px solid #17212b;outline-offset:4px}</style><main><h1>${text.standaloneTitle}</h1><p>${text.standaloneBody}</p><a href="${escaped}" rel="noopener noreferrer" referrerpolicy="no-referrer">${text.standaloneOpen}</a></main></html>`,
    {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-language": locale,
        "cache-control": "private, no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

// The Hosted 303 has no representation language. Match the language order
// used by the Hosted billing document for the same forwarded preference.
function billingLanguageFromHeader(value: string | null): BillingLanguage {
  let selected: BillingLanguage = "en";
  let bestWeight = 0;
  for (const range of value?.toLowerCase().split(",") ?? []) {
    const [tag, weight] = range.trim().split(";");
    const language = tag?.trim().split("-", 1)[0];
    if (language !== "ja" && language !== "en") continue;
    const quality = weight === undefined ? 1 : Number(/^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.exec(weight.trim())?.[1]);
    if (quality > bestWeight) {
      selected = language;
      bestWeight = quality;
    }
  }
  return selected;
}

function viewNavigationConfirmation(result: Response, locale: BillingLanguage): Response | null {
  const location = result.headers.get("location");
  if (!location || location.length > 4096) return null;
  try {
    const destination = new URL(location);
    if (destination.protocol !== "https:" || destination.username || destination.password ||
      destination.hash || destination.href !== location) return null;
  } catch { return null; }
  // RPC may represent an empty redirect body as a stream. It is never the
  // confirmation document; cancel ownership without awaiting a hostile body.
  void result.body?.cancel().catch(() => undefined);
  // The selected private receiver already owns this destination. A form's
  // cross-origin 303 is blocked by the original document's form-action 'self'.
  // Keep that policy and expose one explicit GET link to the same saved view.
  const escaped = location.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("'", "&#39;");
  const headers = new Headers(result.headers);
  for (const name of ["location", "content-length", "content-encoding", "content-disposition", "refresh", "link"]) headers.delete(name);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("content-language", locale);
  headers.set("cache-control", "private, no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("content-security-policy", "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  headers.set("x-content-type-options", "nosniff");
  const text = billingViewText[locale];
  return new Response(`<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>${text.title}</title><main><h1>${text.title}</h1><p>${text.ready}</p><a href="${escaped}" referrerpolicy="no-referrer">${text.open}</a></main></html>`, {
    status: 200, headers,
  });
}

// Account forms may have committed before a response was lost. Preserve
// the failure status and offer only a fresh authenticated GET.
function accountRecovery(workspaceId: string, locale: BillingLanguage, status: number): Response {
  const title = locale === "ja" ? "お手続きの結果を確認してください" : "Check the status of your request";
  const access = status === 401 || status === 403;
  const message = locale === "ja"
    ? access ? "ログイン状態と、このワークスペースでの支払い権限を確認してください。"
      : "お手続きの結果を確認できませんでした。"
    : access ? "Check that you are signed in and have billing permission for this workspace."
      : "We could not confirm the outcome of your request.";
  const advice = locale === "ja"
    ? "再送信する前に、契約と請求の状況を確認してください。"
    : "Review your subscriptions and billing before submitting again.";
  return billingReturnPage(workspaceId, locale, status, title, message, advice);
}

function quoteInputPage(workspaceId: string, locale: BillingLanguage, missingService: boolean): Response {
  return billingReturnPage(workspaceId, locale, 400,
    locale === "ja" ? "見積もりの入力を確認してください" : "Check your quote details",
    missingService
      ? locale === "ja" ? "見積もりに含めるサービスを1つ以上選んでください。" : "Select at least one service for the quote."
      : locale === "ja" ? "サービス、月間上限、支払い方法を確認してください。月額基本料がある場合、稼働の申込みには基本料を超える上限が必要です。"
        : "Check your services, monthly limit and payment method. If a monthly base applies, runtime requires a limit above it.");
}

function billingReturnPage(
  workspaceId: string, locale: BillingLanguage, status: number,
  title: string, message: string, advice?: string,
): Response {
  const label = locale === "ja" ? "契約と請求を確認する" : "Review subscriptions and billing";
  const href = accountPath + "?workspaceId=" + encodeURIComponent(workspaceId);
  return new Response(`<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><main><h1>${title}</h1><p>${message}</p>${advice ? `<p>${advice}</p>` : ""}<a href="${href}">${label}</a></main></html>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-language": locale,
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

function viewNavigationRecovery(workspaceId: string, locale: BillingLanguage, outcome: 200 | 401 | 503 | "session-unavailable", account = false): Response {
  const path = `${account ? accountPath : basePath}?workspaceId=${encodeURIComponent(workspaceId)}`;
  const returnPath = `${path}&lang=${locale}`;
  const sessionUnknown = outcome === "session-unavailable";
  const status = sessionUnknown ? 503 : outcome;
  const requiresSignIn = status === 401;
  const signInHref = `/auth/oidc/login?return=${encodeURIComponent(`${returnPath}&resume=1`)}`;
  const href = requiresSignIn ? signInHref : (account ? path : returnPath).replaceAll("&", "&amp;");
  const text = billingViewText[locale];
  const title = sessionUnknown ? text.sessionUnknown : requiresSignIn ? text.signInRequired : status === 200 ? text.title : text.unconfirmed;
  const prompt = sessionUnknown ? text.sessionHelp : requiresSignIn ? text.signInPrompt : text.check;
  const label = sessionUnknown ? text.retry : requiresSignIn ? text.signIn : text.returnToBilling;
  const alternate = sessionUnknown ? `<p><a href="${signInHref}">${text.signInAgain}</a></p>` : "";
  const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${title}</title><main><h1>${title}</h1><p>${prompt}</p><a href="${href}">${label}</a>${alternate}</main></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-language": locale,
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

// A cross-site redirect must end before reading the RP session. Both links
// use only a locally validated path and cannot authorize an attempt.
function hostLoginPage(path: string, locale: BillingLanguage, status: number): Response {
  const ja = locale === "ja";
  const signIn = status === 401;
  const label = signIn ? billingViewText[locale].signIn : ja ? "接続の確認へ進む" : "Continue to connection details";
  const title = status === 200 ? (ja ? "Takoserver に接続" : "Connect to Takoserver")
    : signIn ? (ja ? "サインインしてください" : "Sign in to continue")
    : (ja ? "ログインを確認できませんでした" : "Could not confirm sign-in");
  const href = signIn ? "/sign-in?return=" + encodeURIComponent(path) : path;
  const message = status === 200
    ? (ja ? "Takosumi で接続を始めた方は、次の画面で確認コードを入力してください。心当たりがなければ、この画面を閉じてください。"
      : "If you started this connection in Takosumi, enter your code on the next screen. Otherwise, close this window.")
    : signIn ? (ja ? "Takosumi にログインしてから、この接続の確認に戻ります。" : "Sign in to Takosumi to return to this connection.")
    : (ja ? "接続元の画面で結果を確認し、必要な場合だけ確認画面を開き直してください。" : "Check Takosumi for the result before reopening the confirmation page.");
  return new Response(`<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;padding:1.25rem;background:#f4f7fa;color:#17212b;font:1rem/1.6 system-ui,sans-serif}main{max-width:32rem;margin:8vh auto;padding:clamp(1.25rem,5vw,2rem);background:white;border:1px solid #d6dee7;border-radius:1rem}h1{font-size:1.5rem;margin:0}p{margin:1rem 0 1.5rem}a{display:block;padding:.8rem;text-align:center;text-decoration:none;background:#1657c5;color:white;font-weight:650;border-radius:.5rem}a:focus-visible{outline:3px solid #17212b;outline-offset:4px}</style><main><h1>${title}</h1><p>${message}</p><a href="${href}">${label}</a></main></html>`, {
    status, headers: {
      "content-type": "text/html; charset=utf-8", "content-language": locale,
      "cache-control": "private, no-store", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

function hostLoginResponse(result: Response, attempt: string, post: boolean): Response | undefined {
  const source = result.headers;
  if (result.redirected || !result.body || result.bodyUsed || result.body.locked ||
    ![200, 400, 403, 404, 413, 415, 429, 503].includes(result.status) ||
    ["location", "refresh", "content-disposition", "content-encoding", "content-range"].some(name => source.has(name)) ||
    !/^text\/html(?:;\s*charset=utf-8)?$/iu.test(source.get("content-type") ?? "") ||
    !source.get("cache-control")?.split(",").some(value => value.trim().toLowerCase() === "no-store")) return;
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store",
    "referrer-policy": "same-origin", "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  const language = source.get("content-language");
  if (language === "ja" || language === "en") headers.set("content-language", language);
  headers.set("cross-origin-opener-policy", "same-origin");
  headers.set("x-frame-options", "DENY");
  const retry = source.get("retry-after");
  if (result.status === 429 && retry && /^[1-9][0-9]{0,8}$/u.test(retry)) headers.set("retry-after", retry);
  const cookies = typeof source.getSetCookie === "function" ? source.getSetCookie()
    : (source as Headers & { getAll(name: string): string[] }).getAll("Set-Cookie");
  if (cookies.length > 1 || (result.status === 200 && cookies.length !== 1)) return;
  const cookie = cookies[0];
  if (cookie !== undefined) {
    const prefix = `__Host-tsn-confirm-${attempt}=`;
    const clear = post && result.status === 200;
    const suffix = `; Path=/; Max-Age=${clear ? 0 : 900}; HttpOnly; SameSite=Strict; Secure`;
    if (!(result.status === 200 || (post && [400, 403, 429].includes(result.status))) ||
      !cookie.startsWith(prefix) || !cookie.endsWith(suffix)) return;
    const value = cookie.slice(prefix.length, -suffix.length);
    if (clear ? value !== "" : !/^[a-f0-9]{32}\.[a-f0-9]{64}$/u.test(value)) return;
    headers.set("set-cookie", cookie);
  }
  return new Response(result.body, { status: result.status, headers });
}

/**
 * Optional browser-only private-RP bridge, before generic credential stripping.
 * The session is a canonical assertion, not membership or financial authority.
 * The receiver must independently authenticate this Request and qualify every
 * financial operation; an absent receiver never falls back to an extension.
 */
export async function handlePlatformBrowserBillingRequest(
  request: Request,
  env: SharedAuthEnvironment & { readonly TAKOSUMI_PAYMENT_METHOD_CHECKOUT_ORIGIN?: string },
  route: PlatformExtensionRoute | undefined,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const payment = url.pathname === paymentMethodPath;
  const exporting = url.pathname === exportsPath;
  const login = url.pathname.startsWith(hostLoginPrefix);
  const attempt = login ? url.pathname.slice(hostLoginPrefix.length) : "";
  if (login && (!/^[a-f0-9]{48}$/u.test(attempt) ||
    request.url !== url.origin + url.pathname || request.headers.has("content-encoding"))) {
    return response(400, "invalid_login_request");
  }
  if ((payment || exporting || login) && !sharedAuthConfigured(env)) return response(404, "not_found");
  const account = payment || url.pathname === accountPath || url.pathname.startsWith(`${accountPath}/`);
  if (!(payment || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`)) ||
    !sharedAuthConfigured(env)) return undefined;
  // The dedicated Account link does not enable existing subscription/top-up forms.
  if (!account && route?.contributions?.length === 1 && route.contributions[0]?.href === accountPath)
    return response(404, "not_found");
  const method = request.method;
  const headers = new Headers(request.headers);
  const signal = request.signal;
  // Capture all binding methods, configuration and original headers before any
  // await. No live env, route or request-header lookup can retarget this call.
  const binding = env.HOSTED;
  const standaloneRaw = env.TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN;
  const selected = {
    TAKOSUMI_SHARED_AUTH_PROFILE: env.TAKOSUMI_SHARED_AUTH_PROFILE,
    TAKOSUMI_SHARED_AUTH_ORIGIN: env.TAKOSUMI_SHARED_AUTH_ORIGIN,
    TAKOSUMI_ENVIRONMENT: env.TAKOSUMI_ENVIRONMENT,
  };
  if (standaloneRaw !== undefined && account && !login) {
    const standaloneOrigin = parseStandaloneAccountOrigin(standaloneRaw, url.origin, {
      allowWorkersDev: selected.TAKOSUMI_ENVIRONMENT === "staging",
    });
    if (standaloneOrigin === null || standaloneOrigin === undefined) {
      return response(503, "billing_unavailable");
    }
    if (url.pathname !== accountPath && url.pathname !== paymentMethodPath) {
      return response(404, "not_found");
    }
    if (method !== "GET") {
      return response(405, "method_not_allowed", "GET");
    }
    if (url.origin !== selected.TAKOSUMI_SHARED_AUTH_ORIGIN) {
      return response(404, "not_found");
    }
    for (const name of headers.keys()) {
      if (name === "authorization" || name === "proxy-authorization" ||
        name.startsWith("x-auth-") || name.startsWith("x-takosumi-") ||
        name.startsWith("x-financial-") ||
        ["x-principal", "x-payer", "x-authority", "x-source-epoch", "x-organization-id", "x-workspace-ref"].includes(name)) {
        return response(401, "unauthenticated");
      }
    }
    const candidate = binding && typeof binding === "object" ? (binding as Partial<SharedAuthRpc>) : undefined;
    const authenticate = candidate?.authenticateSharedAuth;
    const authFetch = candidate?.fetchSharedAuth;
    const resolve = candidate?.resolveSharedAuthWorkspace;
    if (!binding || typeof binding !== "object" ||
      typeof authenticate !== "function" || typeof authFetch !== "function" || typeof resolve !== "function") {
      return response(503, "billing_unavailable");
    }
    const originHeader = headers.get("origin");
    const siteHeader = headers.get("sec-fetch-site");
    const foreignOrigin = originHeader !== null && originHeader !== url.origin;
    const foreignSite = siteHeader !== null && siteHeader !== "same-origin" && siteHeader !== "none";
    const query = url.searchParams;
    const selectedWorkspace = query.get("workspaceId");
    const language = query.get("lang");
    const acceptedTypes = parseAcceptedMediaTypes(headers.get("accept"));
    const acceptsHtml = acceptedTypes.has("text/html");
    const wantsJson = !acceptsHtml && acceptedTypes.has("application/json");
    if (url.pathname === accountPath && acceptsHtml && !signal.aborted &&
      !foreignOrigin && (!foreignSite || siteHeader === "cross-site") &&
      headers.get("sec-fetch-mode") === "navigate" && headers.get("sec-fetch-dest") === "document" &&
      query.size === 3 && query.get("resume") === "1" && exactViewWorkspace(selectedWorkspace) &&
      (language === "en" || language === "ja")) {
      return viewNavigationRecovery(selectedWorkspace, language, 200, true);
    }
    if (foreignOrigin || foreignSite) return response(403, "csrf_failed");
    const allowedQuery = payment ? ["workspaceId"] : ["workspaceId", "orderId", "runnerPlanId"];
    if (!exactViewWorkspace(selectedWorkspace) ||
      [...query.keys()].some((key) => !allowedQuery.includes(key) || query.getAll(key).length !== 1) ||
      (query.has("orderId") && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(query.get("orderId") ?? "")) ||
      (query.has("runnerPlanId") && (query.has("orderId") || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(query.get("runnerPlanId") ?? "")))) {
      return response(400, "invalid_billing_request");
    }
    if (signal.aborted) return response(400, "invalid_billing_request");
    const rpc: SharedAuthRpc = Object.freeze({
      fetchSharedAuth: (value: Request) => Reflect.apply(authFetch, binding, [value]),
      authenticateSharedAuth: (value: Request) => Reflect.apply(authenticate, binding, [value]),
      resolveSharedAuthWorkspace: (value: Request, id: string) => Reflect.apply(resolve, binding, [value, id]),
    });
    const capturedEnv = Object.freeze({ ...selected, HOSTED: rpc });
    const privateHeaders = new Headers();
    for (const name of ["cookie", "origin", "sec-fetch-site", "accept"]) {
      const value = headers.get(name);
      if (value !== null) privateHeaders.set(name, value);
    }
    const authRequest = new Request(url, { method: "GET", headers: privateHeaders, redirect: "manual", signal });
    const identity = await authenticateSharedAuthWithContentionRetry(authRequest, capturedEnv);
    if (signal.aborted) return response(400, "invalid_billing_request");
    const locale = billingLanguageFromHeader(headers.get("accept-language"));
    if (identity?.kind === "unauthenticated") {
      return acceptsHtml ? viewNavigationRecovery(selectedWorkspace, locale, 401, true) : response(401, "unauthenticated");
    }
    if (identity?.kind !== "authenticated") {
      return acceptsHtml
        ? viewNavigationRecovery(selectedWorkspace, locale, "session-unavailable", true)
        : response(503, "billing_unavailable");
    }
    return standaloneAccountHandoffResponse(standaloneOrigin, locale, wantsJson);
  }
  const loginPage = (status: number) => hostLoginPage(url.pathname, billingLanguageFromHeader(headers.get("accept-language")), status);
  if (!login && !readPaths.has(url.pathname) && !actionPaths.has(url.pathname)) {
    return response(404, "not_found");
  }
  const allow = [login || readPaths.has(url.pathname) ? "GET" : "", login || actionPaths.has(url.pathname) ? "POST" : ""]
    .filter(Boolean);
  if (!allow.includes(method)) {
    return response(405, "method_not_allowed", allow.join(", "));
  }
  const selectedStaging = selected.TAKOSUMI_SHARED_AUTH_PROFILE === "shared-account" &&
    selected.TAKOSUMI_ENVIRONMENT === "staging";
  const baseView = url.pathname === basePath;
  // Generate a request-local log join only for the selected base view.
  // Public x-takosumi-* headers are rejected below and are never its source.
  let billingTrace: string | undefined;
  if (selectedStaging && baseView) {
    try { billingTrace = `brpc_${crypto.randomUUID().replaceAll("-", "")}`; } catch { /* diagnostics cannot block the request */ }
  }
  const logFailure = (phase: BillingFailurePhase): void => {
    if (!selectedStaging) return;
    try { console.error("takosumi_browser_billing_failure_phase", phase, ...(billingTrace ? [billingTrace] : [])); }
    catch { /* logging cannot change the reply */ }
  };
  const failed = (phase: BillingFailurePhase, result: Response): Response => {
    logFailure(phase);
    if (selectedStaging && baseView && result.status === 503) {
      try { result.headers.set(failurePhaseHeader, phase); } catch { /* diagnostics cannot change the reply */ }
    }
    return result;
  };
  if (!route || route.basePath !== basePath || route.matchMode === "exact" ||
    (account && (!route.contributions?.some(item => item.slot === "workspace.billing" && item.presentation === "link" && item.href === accountPath) ||
      route.handlerKey !== "HOSTED" || route.workspaceContext !== "query-required" ||
      route.ownsPathSubtree !== true || route.capabilities?.includes("billing.commercial.v1"))) ||
    (route.authMode ?? "platform") !== "platform" || route.authDelivery !== "context" ||
    !binding || typeof binding !== "object" ||
    Reflect.get(env, route.handlerKey) !== binding) {
    return failed("preflight", login ? loginPage(503) : response(503, "billing_unavailable"));
  }
  const candidate = binding as Partial<BrowserBillingRpc>;
  const authenticate = candidate.authenticateSharedAuth;
  const authFetch = candidate.fetchSharedAuth;
  const resolve = candidate.resolveSharedAuthWorkspace;
  const dashboard = candidate.fetchWorkspaceDashboard;
  if (typeof authenticate !== "function" || typeof authFetch !== "function" ||
    typeof resolve !== "function" || typeof dashboard !== "function") {
    return failed("preflight", login ? loginPage(503) : response(503, "billing_unavailable"));
  }
  // RPC method properties are proxies: looking up their `.bind` would invoke
  // a remote method named "bind". Reflect.apply captures the real local call
  // target and receiver without traversing another RPC property.
  const rpc: SharedAuthRpc = Object.freeze({
    fetchSharedAuth: (value: Request) => Reflect.apply(authFetch, binding, [value]),
    authenticateSharedAuth: (value: Request) => Reflect.apply(authenticate, binding, [value]),
    resolveSharedAuthWorkspace: (value: Request, id: string) => Reflect.apply(resolve, binding, [value, id]),
  });
  const certificate = account ? stagingCertificate(request, selected) : undefined;
  const dispatch = (value: Request, session: Parameters<BrowserBillingRpc["fetchWorkspaceDashboard"]>[1]) =>
    Reflect.apply(dashboard, binding, certificate ? [value, session, certificate] : [value, session]);
  const capturedEnv = Object.freeze({ ...selected, HOSTED: rpc });
  if (!selectedStaging) return login ? response(404, "not_found") : response(503, "billing_unavailable");
  if (url.origin !== selected.TAKOSUMI_SHARED_AUTH_ORIGIN) return response(404, "not_found");
  // Explicit credentials cannot fall back to cookies. Public authority-shaped
  // headers are rejected, not interpreted as private caller identity.
  for (const name of headers.keys()) {
    if (name === "authorization" || name === "proxy-authorization" ||
      name.startsWith("x-auth-") || name.startsWith("x-takosumi-") ||
      name.startsWith("x-financial-") ||
      ["x-principal", "x-payer", "x-authority", "x-source-epoch", "x-organization-id", "x-workspace-ref"].includes(name)) {
      return response(401, "unauthenticated");
    }
  }
  if (payment) {
    const portal = candidate.fetchNextPaymentMethod;
    if (route.contributions?.length !== 1 || typeof portal !== "function") return response(503, "billing_unavailable");
    return paymentMethod(request, url, headers, env.TAKOSUMI_PAYMENT_METHOD_CHECKOUT_ORIGIN,
      value => Reflect.apply(portal, binding, certificate ? [value, certificate] : [value]));
  }
  const origin = headers.get("origin");
  const site = headers.get("sec-fetch-site");
  const foreignOrigin = origin !== null && origin !== url.origin;
  const foreignSite = site !== null && site !== "same-origin" && site !== "none";
  const query = url.searchParams;
  const language = query.get("lang");
  // Only the attempt identifies a host sign-in. Hosted resolves the Workspace privately.
  const selectedWorkspace = query.get("workspaceId");
  const acceptsHtml = headers.get("accept")?.split(",").some((type) => type.trim() === "text/html");
  if (login && method === "GET" && acceptsHtml && !signal.aborted && !foreignOrigin &&
    (site === "cross-site" || site === "same-site") && headers.get("sec-fetch-mode") === "navigate" &&
    headers.get("sec-fetch-dest") === "document") return loginPage(200);
  if (login && method === "POST" && site !== null && site !== "same-origin") return response(403, "csrf_failed");
  // An OIDC redirect chain may still be cross-site after the local callback.
  // Only this data-free landing is available there. The link starts a fresh
  // same-origin GET subject to the ordinary billing and RP checks.
  if ((baseView || url.pathname === accountPath) && method === "GET" && acceptsHtml && !signal.aborted &&
    !foreignOrigin && (!foreignSite || site === "cross-site") &&
    headers.get("sec-fetch-mode") === "navigate" && headers.get("sec-fetch-dest") === "document" &&
    query.size === 3 && query.get("resume") === "1" && exactViewWorkspace(selectedWorkspace) &&
    (language === "en" || language === "ja")) {
    return viewNavigationRecovery(selectedWorkspace, language, 200, account);
  }
  if (foreignOrigin || (method === "POST" && origin !== url.origin) || foreignSite) {
    return response(403, "csrf_failed");
  }
  const statement = url.pathname === statementPath;
  if (exporting && (url.hash || headers.has("content-encoding") ||
    (query.has("after") && !exportUid.test(query.get("after") ?? "")))) {
    return response(400, "invalid_billing_request");
  }
  const allowedQuery = exporting
    ? method === "GET" ? ["workspaceId", "after"] : ["workspaceId"]
    : statement
    ? ["workspaceId", "startMs", "after"]
    : account
    ? method === "GET" ? ["workspaceId", "orderId", "runnerPlanId"] : ["workspaceId"]
    : method === "GET" ? ["workspaceId", "format"] : ["workspaceId"];
  if (statement) {
    const period = query.get("startMs") ?? "";
    const after = query.get("after") ?? "";
    const decimal = /^(0|[1-9][0-9]{0,15})$/u;
    if (!decimal.test(period) || !Number.isFinite(new Date(Number(period)).getTime()) ||
      !decimal.test(after) || !Number.isSafeInteger(Number(after)) || url.hash) {
      return response(400, "invalid_billing_request");
    }
  }
  if (account && !login && (!exactViewWorkspace(selectedWorkspace) ||
    (query.has("orderId") && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(query.get("orderId") ?? "")))) {
    return response(400, "invalid_billing_request");
  }
  if (query.has("runnerPlanId") && (url.pathname !== accountPath || method !== "GET" || query.has("orderId") ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(query.get("runnerPlanId") ?? ""))) {
    return response(400, "invalid_billing_request");
  }
  if (baseView) allowedQuery.push("lang");
  if ([...query.keys()].some((key) => !allowedQuery.includes(key) || query.getAll(key).length !== 1) ||
    (query.has("format") && query.get("format") !== "json") ||
    (language !== null && language !== "en" && language !== "ja")) {
    return response(400, "invalid_billing_request");
  }
  if ((selectedWorkspace !== null && !safeWorkspace.test(selectedWorkspace)) ||
    (method === "GET" && !login && selectedWorkspace === null) ||
    (method === "POST" && url.pathname === basePath && !exactViewWorkspace(selectedWorkspace))) {
    return response(400, "invalid_billing_request");
  }
  if (signal.aborted) return response(400, login ? "invalid_login_request" : "invalid_billing_request");

  const quoteInput = account && url.pathname === accountPath + "/quote" && method === "POST" &&
    acceptsHtml && exactViewWorkspace(selectedWorkspace)
    ? (missingService: boolean) => quoteInputPage(selectedWorkspace, billingLanguageFromHeader(headers.get("accept-language")), missingService)
    : undefined;
  const contentType = headers.get("content-type")?.split(";")[0];
  let body: Uint8Array<ArrayBuffer> | undefined;
  let downloadUid: string | undefined;
  if (method === "POST") {
    if (login && !/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/iu.test(headers.get("content-type") ?? ""))
      return response(415, "unsupported_media_type");
    if (language !== null && contentType !== "application/x-www-form-urlencoded") {
      return response(400, "invalid_billing_request");
    }
    if (contentType !== "application/json" && contentType !== "application/x-www-form-urlencoded") {
      return response(415, "unsupported_media_type");
    }
    if (account && contentType !== "application/x-www-form-urlencoded") return response(415, "unsupported_media_type");
    const limit = account && !login ? 8192 : bodyLimit;
    const length = headers.get("content-length");
    if (length !== null && (!/^(0|[1-9][0-9]*)$/u.test(length) || Number(length) > limit)) {
      return response(413, login ? "login_body_too_large" : "billing_body_too_large");
    }
    try {
      body = await readBoundedBody(request, signal, limit);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
      const fields = contentType === "application/json" ? flatJson(text) : formFields(text);
      if (login) {
        // The Host handles empty selections and user input, including denial without a choice.
        if (Object.keys(fields).length !== 4 || !["csrf", "userCode", "organization"].every(key => Object.hasOwn(fields, key)) ||
          (fields.action !== "approve" && fields.action !== "deny")) return response(400, "invalid_login_request");
      } else if (exporting) {
        if (Object.keys(fields).length !== 2 ||
          typeof fields.uid !== "string" || !exportUid.test(fields.uid) ||
          typeof fields.generation !== "string" || !/^[1-9][0-9]{0,14}$/u.test(fields.generation)) {
          return response(400, "invalid_billing_request");
        }
        downloadUid = fields.uid;
      } else if (account) {
        const valid = accountFields(url.pathname, fields);
        if (valid === null && quoteInput) return quoteInput(true);
        if (!valid) return response(400, "invalid_billing_request");
      } else if (!validAction(url.pathname, fields, contentType === "application/x-www-form-urlencoded") ||
        (selectedWorkspace !== null && fields.workspaceId !== selectedWorkspace)) {
        return response(400, "invalid_billing_request");
      }
    } catch (error) {
      if (login) return response(error instanceof BillingBodyTimeout ? 408 : error instanceof RangeError ? 413 : 400, "invalid_login_request");
      if (error instanceof BillingBodyTimeout) return response(408, "billing_body_timeout");
      return error instanceof RangeError
        ? response(413, "billing_body_too_large")
        : response(400, "invalid_billing_request");
    }
  }

  const accountFailure = account && !login && method === "POST" && acceptsHtml && exactViewWorkspace(selectedWorkspace)
    ? (status: number) => {
      const locale = billingLanguageFromHeader(headers.get("accept-language"));
      return exporting ? billingReturnPage(selectedWorkspace, locale, status,
        locale === "ja" ? "データベースをダウンロードできません" : "Database download unavailable",
        locale === "ja" ? "ログイン状態とワークスペースの権限を確認し、一覧を開き直してください。" :
          "Check your sign-in and workspace permissions, then reopen the list.") :
        accountRecovery(selectedWorkspace, locale, status);
    }
    : undefined;
  const acceptLanguage = baseView ? language ?? headers.get("accept-language") : null;
  const accountAcceptLanguage = account && (method === "GET" || exporting || login) ? headers.get("accept-language") : null;
  const recoveryWorkspace = (baseView || (account && method === "GET")) &&
    (method === "GET" ? !query.has("format") : contentType === "application/x-www-form-urlencoded") &&
    acceptsHtml &&
    exactViewWorkspace(selectedWorkspace) ? selectedWorkspace : undefined;
  const signInRequired = () => login ? loginPage(401) : accountFailure ? accountFailure(401) : recoveryWorkspace === undefined
    ? response(401, "unauthenticated")
    : viewNavigationRecovery(recoveryWorkspace, billingLanguageFromHeader(accountAcceptLanguage ?? acceptLanguage), 401, account);

  const privateHeaders = new Headers();
  for (const name of ["cookie", "origin", "sec-fetch-site", "accept", ...(method === "POST" ? ["content-type"] : [])]) {
    const value = headers.get(name);
    if (value !== null) privateHeaders.set(name, value);
  }
  // Authentication gets a headers-only snapshot, so no tee or duplicate body
  // read exists. Only the narrow dashboard RPC receives the bounded body bytes.
  if (signal.aborted) return response(400, login ? "invalid_login_request" : "invalid_billing_request");
  const timings: ServerTimingBucket = baseView && method === "GET" && !query.has("format") ? [] : undefined;
  const authRequest = new Request(url, {
    method, headers: privateHeaders, redirect: "manual", signal,
  });
  const identity = await measureServerTiming(timings, "tk_billing_rp_auth", () =>
    account && method === "GET"
      ? authenticateSharedAuthWithContentionRetry(authRequest, capturedEnv, billingTrace)
      : authenticateSharedAuthRequest(
        authRequest, capturedEnv, billingTrace,
        account ? { browserAuthDeadline: true } : undefined,
      ));
  if (signal.aborted) return response(400, login ? "invalid_login_request" : "invalid_billing_request");
  if (identity?.kind === "unauthenticated") return signInRequired();
  if (identity?.kind !== "authenticated") {
    if (login) return failed("auth-unavailable", loginPage(503));
    if (account && recoveryWorkspace !== undefined)
      return failed("auth-unavailable", viewNavigationRecovery(recoveryWorkspace, billingLanguageFromHeader(accountAcceptLanguage), "session-unavailable", true));
    return failed("auth-unavailable", accountFailure?.(503) ?? response(503, "billing_unavailable"));
  }
  const dashboardUrl = new URL(url);
  if (language !== null) {
    // Keep the original spelling and order of selectors that older receivers accept.
    dashboardUrl.search = url.search.slice(1).split("&")
      .filter((field) => !new URLSearchParams(field).has("lang")).join("&");
  }
  if (accountAcceptLanguage !== null) {
    privateHeaders.set("accept-language", billingLanguageFromHeader(accountAcceptLanguage));
  } else if (acceptLanguage !== null) {
    privateHeaders.set("accept-language", acceptLanguage);
  }
  const dispatchUnavailable = () => login ? loginPage(503) : accountFailure ? accountFailure(503) : recoveryWorkspace === undefined
    ? response(503, "billing_unavailable")
    : viewNavigationRecovery(recoveryWorkspace, billingLanguageFromHeader(accountAcceptLanguage ?? acceptLanguage), 503, account);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispatchDeadline = Symbol();
  let awaitingDispatch = false;
  try {
    const result = await measureServerTiming(timings, "tk_billing_rpc", () => {
      const privateRequest = new Request(dashboardUrl, { method, headers: privateHeaders, body, redirect: "manual" });
      awaitingDispatch = true;
      const pending = Promise.resolve(dispatch(privateRequest, Object.freeze({ authKind: "session", subject: identity.accountId })));
      return Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(dispatchDeadline);
            // A late export still owns a private stream. Never leave it unread.
            if (exporting) void pending.then(late => late.body?.cancel()).catch(() => undefined);
          }, baseView ? viewDispatchTimeoutMs : financialDispatchTimeoutMs);
        }),
      ]);
    });
    awaitingDispatch = false;
    if (!(result instanceof Response)) {
      return failed("dispatch-nonresponse", dispatchUnavailable());
    }
    if (login) {
      const safe = !signal.aborted && hostLoginResponse(result, attempt, method === "POST");
      if (safe) return safe;
      void result.body?.cancel().catch(() => undefined);
      return result.status === 401 ? signInRequired() : dispatchUnavailable();
    }
    if (result.status === 401 && recoveryWorkspace !== undefined) {
      // The selected Hosted view rechecks the RP after the gateway. Its
      // unauthenticated response has no browser session headers to forward.
      void result.body?.cancel().catch(() => undefined);
      return signInRequired();
    }
    // A Web grant can expire during the return from Checkout. Give a
    // human navigating the account page a clean read-only return, never a
    // replay of the processor callback, quote or original form.
    if (url.pathname === accountPath && method === "GET" && recoveryWorkspace !== undefined &&
      [403, 409, 503].includes(result.status) &&
      result.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json") {
      void result.body?.cancel().catch(() => undefined);
      const locale = billingLanguageFromHeader(accountAcceptLanguage);
      if (result.status === 503) return failed("receiver-returned503", viewNavigationRecovery(recoveryWorkspace, locale, 503, true));
      return billingReturnPage(recoveryWorkspace, locale, result.status,
        locale === "ja" ? "請求情報を表示できません" : "Billing information unavailable",
        locale === "ja" ? "ログイン状態とワークスペースの権限を確認して、料金画面を開き直してください。" :
          "Check your sign-in and workspace permissions, then reopen billing.",
        locale === "ja" ? "カードを登録した場合は、再登録する前に支払い方法を確認してください。" :
          "If you just added a card, check your payment methods before trying again.");
    }
    if (quoteInput && result.status === 400) {
      void result.body?.cancel().catch(() => undefined);
      return quoteInput(false);
    }
    if (accountFailure && [401, 403, 409, 503].includes(result.status)) {
      void result.body?.cancel().catch(() => undefined);
      const page = accountFailure(result.status);
      return result.status === 503 ? failed("receiver-returned503", page) : page;
    }
    if (exporting) {
      const safe = !signal.aborted && exportResponse(result, downloadUid);
      if (safe) return safe;
      void result.body?.cancel().catch(() => undefined);
      if ([400, 401, 403, 404, 409, 410, 429].includes(result.status)) {
        return accountFailure?.(result.status) ?? response(result.status, "export_unavailable");
      }
      return dispatchUnavailable();
    }
    let selectedResult = result;
    if (account && result.status >= 300 && result.status < 400) {
      const location = result.headers.get("location");
      if (method !== "POST" || result.status !== 303 || !location ||
        !validAccountReturn(location, url, selectedWorkspace)) {
        void result.body?.cancel().catch(() => undefined);
        return failed("dispatch-invalid-redirect", dispatchUnavailable());
      }
    }
    if (baseView && method === "POST" && result.status === 303) {
      const confirmation = viewNavigationConfirmation(result, billingLanguageFromHeader(acceptLanguage));
      if (!confirmation) return failed("dispatch-invalid-redirect", response(503, "billing_unavailable"));
      selectedResult = confirmation;
    }
    const responseHeaders = new Headers(selectedResult.headers);
    responseHeaders.delete(failurePhaseHeader);
    responseHeaders.set("cache-control", "private, no-store");
    const returned = new Response(selectedResult.body, { status: selectedResult.status, statusText: selectedResult.statusText, headers: responseHeaders });
    if (returned.status === 503) return failed("receiver-returned503", returned);
    // Only authenticated HTML page loads expose these two fixed durations.
    if (timings && returned.status === 200 &&
      responseHeaders.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/html") {
      return appendServerTiming(returned, timings);
    }
    return returned;
  } catch (error) {
    // A lost response never retries or creates a new operation/reference.
    return failed(error === dispatchDeadline ? "dispatch-timeout" : "dispatch-rejected",
      awaitingDispatch || login ? dispatchUnavailable() : response(503, "billing_unavailable"));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Hosted owns the browser grant and workspace checks. Only its HTML list or
// the requested attachment may cross the gateway, with no response credentials.
function exportResponse(result: Response, uid?: string): Response | undefined {
  const source = result.headers;
  if (result.status !== 200 || result.redirected || !result.body || result.bodyUsed ||
    result.body.locked || ["location", "refresh", "content-encoding", "content-range"].some(name => source.has(name))) return;
  const safe = new Headers({
    "cache-control": "private, no-store", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  const type = source.get("content-type") ?? "";
  if (uid === undefined) {
    if (!/^text\/html(?:;\s*charset=utf-8)?$/iu.test(type) || source.has("content-disposition")) return;
    safe.set("referrer-policy", "same-origin");
    safe.set("content-type", "text/html; charset=utf-8");
    const language = source.get("content-language");
    if (language === "ja" || language === "en") safe.set("content-language", language);
    safe.set("content-security-policy", source.get("content-security-policy") ??
      "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  } else {
    const length = source.get("content-length") ?? "";
    const digest = source.get("x-content-sha256") ?? "";
    const disposition = `attachment; filename="${uid}.sqlite3"`;
    if (type !== "application/vnd.sqlite3" || source.get("content-disposition") !== disposition ||
      !/^[1-9][0-9]*$/u.test(length) || !Number.isSafeInteger(Number(length)) ||
      !/^[a-f0-9]{64}$/u.test(digest) || source.get("x-content-type-options") !== "nosniff" ||
      !source.get("cache-control")?.split(",").some(item => item.trim().toLowerCase() === "no-store")) return;
    safe.set("content-type", type);
    safe.set("content-disposition", disposition);
    safe.set("content-length", length);
    safe.set("x-content-sha256", digest);
  }
  return new Response(result.body, { headers: safe });
}

// The private receiver checks the exact, previously displayed terms. The
// gateway accepts only a bounded browser form with no caller-supplied scope.
// null identifies an otherwise valid quote with no service selected.
function accountFields(path: string, fields: Record<string, unknown>): boolean | null {
  const names = Object.keys(fields);
  if (path === `${accountPath}/runner-approve`) return names.length === 1 && typeof fields.review === "string" && /^sha256:[a-f0-9]{64}$/u.test(fields.review);
  if (path === `${accountPath}/approve`) return names.length === 1 && typeof fields.order === "string" && !!fields.order;
  if (typeof fields.key !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{15,127}$/u.test(fields.key)) return false;
  if (path === `${accountPath}/cancel`) return names.length === 2 && (fields.service === "management" || fields.service === "runtime");
  // Accept exactly one displayed limit. The billing owner independently
  // verifies the installed currency and agreement, including prior caps.
  const maximum = fields.maximumYen !== undefined
    ? fields.maximumUsd === undefined && typeof fields.maximumYen === "string" && /^[1-9][0-9]{0,9}$/u.test(fields.maximumYen)
    : typeof fields.maximumUsd === "string" && !!fields.maximumUsd;
  const quote = path === `${accountPath}/quote` && names.every(name =>
    ["key", "paymentMethodId", "maximumUsd", "maximumYen", "management", "runtime"].includes(name)) &&
    !!fields.paymentMethodId && maximum &&
    (fields.management === undefined || fields.management === "1") && (fields.runtime === undefined || fields.runtime === "1");
  if (!quote) return false;
  return fields.management === "1" || fields.runtime === "1" ? true : null;
}
function validAccountReturn(location: string, source: URL, workspace: string | null): boolean {
  try {
    const target = new URL(location, source);
    const query = target.searchParams;
    const runner = source.pathname === accountPath + "/runner-approve";
    const detail = runner ? "runnerPlanId" : "orderId";
    return target.origin === source.origin && !target.username && !target.password && !target.hash &&
      target.pathname === accountPath && query.get("workspaceId") === workspace &&
      [...query.keys()].every(name => (name === "workspaceId" || name === detail) && query.getAll(name).length === 1) &&
      ((!runner && !query.has(detail)) || /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(query.get(detail) ?? ""));
  } catch { return false; }
}

class BillingBodyTimeout extends Error {}

export async function readBoundedBody(request: Request | Response, signal: AbortSignal, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (signal.aborted || request.bodyUsed || !request.body) throw new TypeError("invalid body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new TypeError("request aborted"));
    timer = setTimeout(() => reject(new BillingBodyTimeout()), bodyReadTimeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), interrupted]);
      // Already-buffered read/done promises can win against an earlier abort
      // rejection by iterable order. Never interpret that as a live request.
      if (signal.aborted) throw new TypeError("request aborted");
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) throw new RangeError("body too large");
      chunks.push(next.value);
    }
  } catch (error) {
    // A hostile underlying cancel() may itself never settle. Cancel ownership
    // immediately, handle its rejection, and never await it at this boundary.
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function formFields(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, value] of new URLSearchParams(text)) {
    if (Object.hasOwn(result, key)) throw new TypeError("duplicate field");
    result[key] = value;
  }
  return result;
}

// The published action DTOs are flat strings, except top-up's integer cash
// amount. Parse that closed grammar without JSON.parse's duplicate-key loss.
function flatJson(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  const string = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  let cursor = 0;
  const space = () => { while (/[ \t\r\n]/u.test(text[cursor] ?? "!") && cursor < text.length) cursor++; };
  const token = (pattern: RegExp) => {
    space(); pattern.lastIndex = cursor;
    const match = pattern.exec(text);
    if (!match) throw new TypeError("invalid field");
    cursor = pattern.lastIndex;
    return JSON.parse(match[0]);
  };
  space();
  if (text[cursor++] !== "{") throw new TypeError("invalid object");
  space();
  if (text[cursor] !== "}") {
    for (;;) {
      const key: string = token(string);
      if (Object.hasOwn(result, key)) throw new TypeError("duplicate field");
      space();
      if (text[cursor++] !== ":") throw new TypeError("invalid field");
      space();
      result[key] = token(text[cursor] === '"' ? string : number);
      space();
      if (text[cursor] === "}") break;
      if (text[cursor++] !== ",") throw new TypeError("invalid object");
    }
  }
  cursor++; space();
  if (cursor !== text.length) throw new TypeError("invalid object");
  return result;
}

function validAction(path: string, fields: Record<string, unknown>, form: boolean): boolean {
  if (path === basePath) {
    return Object.keys(fields).length === 1 && Object.hasOwn(fields, "workspaceId") &&
      exactViewWorkspace(fields.workspaceId);
  }
  const topUp = path === `${basePath}/top-up`;
  const start = path === `${basePath}/subscription`;
  const cancel = path === `${basePath}/subscription/cancel`;
  const expected = Object.hasOwn(fields, "expectedOperationKey");
  const allowed = ["workspaceId", "operationKey", topUp ? "checkoutConsent" : "consent",
    ...(topUp ? [form ? "amountUsd" : "amountMinor"] : cancel ? [] : ["planKey"]),
    ...(expected ? ["expectedOperationKey", ...(start ? ["reconcileOriginalConsent"] : [])] : [])];
  if (Object.keys(fields).sort().join() !== allowed.sort().join() ||
    typeof fields.workspaceId !== "string" || !safeWorkspace.test(fields.workspaceId) ||
    typeof fields.operationKey !== "string" || !safeOperation.test(fields.operationKey) ||
    (expected && (typeof fields.expectedOperationKey !== "string" || !safeOperation.test(fields.expectedOperationKey)))) return false;
  if (topUp) {
    if (fields.checkoutConsent !== "interactive-checkout") return false;
    if (!form) return typeof fields.amountMinor === "number" && Number.isSafeInteger(fields.amountMinor) && fields.amountMinor > 0;
    if (typeof fields.amountUsd !== "string" || !/^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$/u.test(fields.amountUsd)) return false;
    const [whole, fraction = ""] = fields.amountUsd.split(".");
    const minor = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
    return minor > 0n && minor <= BigInt(Number.MAX_SAFE_INTEGER);
  }
  if (fields.consent !== (start ? "subscription-checkout" : cancel ? "cancel-subscription" : "change-subscription-plan")) return false;
  if (!cancel && (typeof fields.planKey !== "string" || !safePlan.test(fields.planKey))) return false;
  return !start || !expected || ["retry-original-subscription", "check-original-subscription"].includes(String(fields.reconcileOriginalConsent));
}

// Hosted authenticates the original browser session itself. A processor return
// can only render a confirmation form or cancellation notice without credentials.
async function paymentMethod(
  request: Request, url: URL, headers: Headers, checkoutOrigin: string | undefined,
  dispatch: (value: Request) => Promise<Response>,
): Promise<Response> {
  const invalid = () => response(400, "invalid_billing_request");
  const workspace = url.searchParams.get("workspaceId");
  if (url.protocol !== "https:" || !exactViewWorkspace(workspace) || request.signal.aborted ||
    headers.has("content-encoding")) return invalid();
  const query = "?workspaceId=" + encodeURIComponent(workspace);
  const entry = url.origin + paymentMethodPath + query;
  const post = request.method === "POST";
  const setup = url.searchParams.get("setup");
  const callback = !post && (request.url === entry + "&cancel=1" ||
    (setup !== null && /^[a-f0-9]{64}$/u.test(setup) && request.url === entry + "&setup=" + setup));
  if (!callback && request.url !== entry) return invalid();
  const origin = headers.get("origin");
  const site = headers.get("sec-fetch-site");
  if (!callback && (((post || origin !== null) && origin !== url.origin) ||
    (site !== null && site !== "same-origin" && (post || site !== "none")))) return response(403, "csrf_failed");
  const html = headers.get("accept")?.split(",").some(type => type.trim().toLowerCase() === "text/html");
  const locale = billingLanguageFromHeader(headers.get("accept-language"));
  const recovery = (status: number) => {
    if (callback) {
      return billingReturnPage(workspace, locale, status,
        locale === "ja" ? "カードの登録状況を確認してください" : "Check your card setup",
        locale === "ja"
          ? "この画面では登録結果を確認できません。カードを再登録する前に、料金画面で支払い方法をご確認ください。"
          : "We couldn’t confirm the result here. Check your payment methods in billing before registering a card again.",
      );
    }
    return !post && status === 401
      ? viewNavigationRecovery(workspace, locale, 401, true)
      : accountRecovery(workspace, locale, status);
  };
  const unavailable = () => html ? recovery(503) : response(503, "billing_unavailable");
  if (!callback && !headers.get("cookie")) return html ? recovery(401) : response(401, "unauthenticated");
  const forwarded = new Headers();
  for (const name of callback ? ["accept-language"] : ["accept-language", "accept", "cookie", "origin", "sec-fetch-site"]) {
    const value = headers.get(name);
    if (value !== null) forwarded.set(name, value);
  }
  let body: Uint8Array<ArrayBuffer> | undefined;
  let action: string | undefined;
  if (post) {
    const type = "application/x-www-form-urlencoded";
    if (headers.get("content-type")?.split(";")[0] !== type) return response(415, "unsupported_media_type");
    forwarded.set("content-type", type);
    const length = headers.get("content-length");
    if (length !== null && (!/^(0|[1-9][0-9]*)$/u.test(length) || Number(length) > 128)) {
      return response(413, "billing_body_too_large");
    }
    try {
      body = await readBoundedBody(request, request.signal, 128);
    } catch (error) {
      if (error instanceof BillingBodyTimeout) return response(408, "billing_body_timeout");
      return error instanceof RangeError ? response(413, "billing_body_too_large") : invalid();
    }
    const text = String.fromCharCode(...body);
    if (!/^(?:begin=[a-f0-9-]{36}\.|finish=|authenticate=)[a-f0-9]{64}$/u.test(text)) return invalid();
    action = text.split("=")[0];
    if (action === "authenticate" && forwarded.get("accept") !== "application/json") return invalid();
    // Refuse before creating a processor session whose redirect we would discard.
    if (action === "begin") {
      try {
        if (!checkoutOrigin || checkoutOrigin === url.origin || checkoutOrigin.includes("*")) return unavailable();
        const checkout = new URL(checkoutOrigin);
        if (checkout.protocol !== "https:" || checkout.origin !== checkoutOrigin) return unavailable();
      } catch { return unavailable(); }
    }
  }
  if (request.signal.aborted) return invalid();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      dispatch(new Request(url, { method: request.method, headers: forwarded, body, redirect: "manual", signal: request.signal })),
      new Promise<never>((_, reject) => { timer = setTimeout(reject, financialDispatchTimeoutMs); }),
    ]);
    if (!(result instanceof Response)) return unavailable();
    // A processor return is an unauthenticated navigation. Never replay it,
    // echo its setup reference or treat cancellation as a confirmed outcome.
    if (callback && html && (result.status !== 200 || !result.body ||
      result.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/html")) {
      void result.body?.cancel().catch(() => undefined);
      return recovery(result.status >= 400 ? result.status : 503);
    }
    // A disabled private portal returns an empty 404. Keep that status
    // and let a browser get back to billing without replaying setup.
    if (html && result.status === 404) {
      void result.body?.cancel().catch(() => undefined);
      if (post) return recovery(404);
      return billingReturnPage(workspace, locale, 404,
        locale === "ja" ? "お支払い方法を登録できません" : "Payment setup is unavailable",
        locale === "ja" ? "現在、お支払い方法の登録は受け付けていません。" : "You can’t add a payment method here right now.",
      );
    }
    if (html && [401, 403, 409, 503].includes(result.status) &&
      result.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/html") {
      void result.body?.cancel().catch(() => undefined);
      return recovery(result.status);
    }
    const safe = new Headers({
      "cache-control": "private, no-store",
      "referrer-policy": result.headers.get("referrer-policy") === "no-referrer" ? "no-referrer" : "same-origin",
      "x-content-type-options": "nosniff",
    });
    if (result.status >= 300 && result.status < 400) {
      void result.body?.cancel().catch(() => undefined);
      const location = result.headers.get("location");
      if (!post || action === "authenticate" || result.status !== 303 || !location) return unavailable();
      if (location !== url.origin + accountPath + query) {
        const target = new URL(location);
        if (action !== "begin" || target.protocol !== "https:" || target.origin !== checkoutOrigin || target.origin === url.origin ||
          target.username || target.password || target.href !== location) return unavailable();
      }
      safe.set("location", location);
      return new Response(null, { status: 303, headers: safe });
    }
    for (const name of ["content-type", "content-security-policy", "content-language"]) {
      const value = result.headers.get(name);
      if (value !== null) safe.set(name, value);
    }
    if (result.status === 405) {
      const allowHeader = result.headers.get("allow");
      if (allowHeader !== null) safe.set("allow", allowHeader);
    }
    if (callback && html) {
      // These are small confirmation documents. A closed or empty RPC stream
      // cannot be used to finish setup, even when its status and MIME type match.
      const document = await readBoundedBody(result, request.signal, 64 * 1024);
      if (!new TextDecoder("utf-8", { fatal: true }).decode(document).trim()) return unavailable();
      return new Response(document, { status: 200, headers: safe });
    }
    return new Response(result.body, { status: result.status, headers: safe });
  } catch {
    return unavailable();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
