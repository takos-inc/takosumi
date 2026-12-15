/**
 * Direct Hosted browser-login handshake from the themed dashboard SPA.
 *
 * When the same-origin Hosted RP route (`/auth/oidc/session`) is known to be
 * present, the SPA can acquire the shared browser-login Web Lock and fetch the
 * JSON issuer authorization URL from `/auth/oidc/login` directly, navigating
 * straight to the issuer without loading the unstyled HTML interstitial. Any
 * failure falls back seamlessly to ordinary document navigation.
 */
import { isKnownSharedAuthRoutePresent } from "./shared-auth-session-preflight.ts";

export const HOSTED_BROWSER_LOGIN_LOCK = "takosumi-hosted-browser-login";
export const HOSTED_BROWSER_LOGIN_ACCEPT =
  "application/vnd.takosumi.hosted-browser-login+json";
export const HOSTED_BROWSER_LOGIN_TIMEOUT_MS = 45_000;
export const HOSTED_BROWSER_LOGIN_POST_NAVIGATE_RESET_MS = 2_000;

const LOCAL_RETURN_BASE_ORIGIN = "https://takosumi.invalid";
const MAX_LOCAL_RETURN_BYTES = 4096;

export type HostedBrowserLoginNavigate = (
  url: string,
  mode: "replace" | "assign",
) => void;

export interface HostedBrowserLoginOptions {
  readonly returnPath?: string;
  readonly fallbackHref: string;
  readonly navigate?: HostedBrowserLoginNavigate;
  readonly navigationMode?: "replace" | "assign";
  /**
   * Caller verified Hosted route presence immediately before clearing local
   * session preflight state (for example on a 401 in account `apiFetch`).
   */
  readonly assumeSharedAuthRoutePresent?: boolean;
  readonly timeoutMs?: number;
  /**
   * Grace period after navigating to the issuer before releasing the single-
   * flight handoff lock. Keeps immediate unload races deduplicated while
   * allowing recovery if navigation is stopped without unloading the document.
   */
  readonly postNavigateResetMs?: number;
}

let inflightLogin: Promise<void> | undefined;
let cancelActiveLogin: (() => void) | undefined;
let postNavigateResetTimer: ReturnType<typeof setTimeout> | undefined;
let pageShowWindow: Window | undefined;
let pageShowCleanup: (() => void) | undefined;

function unrefTimer(handle: unknown): void {
  if (
    typeof handle === "object" &&
    handle !== null &&
    "unref" in handle &&
    typeof (handle as { readonly unref?: unknown }).unref === "function"
  ) {
    (handle as { readonly unref: () => void }).unref();
  }
}

function clearPostNavigateResetTimer(): void {
  if (postNavigateResetTimer !== undefined) {
    clearTimeout(postNavigateResetTimer);
    postNavigateResetTimer = undefined;
  }
}

function resetHostedBrowserLoginState(): void {
  clearPostNavigateResetTimer();
  const cancel = cancelActiveLogin;
  cancelActiveLogin = undefined;
  inflightLogin = undefined;
  cancel?.();
}

function onHostedBrowserLoginPageShow(event: PageTransitionEvent): void {
  if (!event.persisted) return;
  resetHostedBrowserLoginState();
}

function ensurePageShowListener(): void {
  if (
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return;
  }
  if (pageShowWindow === window && pageShowCleanup) return;
  pageShowCleanup?.();
  const target = window;
  target.addEventListener("pageshow", onHostedBrowserLoginPageShow);
  pageShowWindow = target;
  pageShowCleanup = () => {
    if (typeof target.removeEventListener === "function") {
      target.removeEventListener("pageshow", onHostedBrowserLoginPageShow);
    }
    if (pageShowWindow === target) {
      pageShowWindow = undefined;
      pageShowCleanup = undefined;
    }
  };
}

export function resetHostedBrowserLoginForTest(): void {
  resetHostedBrowserLoginState();
  pageShowCleanup?.();
}

export function sanitizeHostedLocalReturnPath(
  value: string | undefined,
): string | undefined {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > MAX_LOCAL_RETURN_BYTES ||
    new TextEncoder().encode(value).byteLength > MAX_LOCAL_RETURN_BYTES ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\\\u0000-\u0020\u007f]/u.test(value)
  ) {
    return undefined;
  }
  try {
    const target = new URL(value, LOCAL_RETURN_BASE_ORIGIN);
    // Dot-segment normalization must not produce a protocol-relative Location.
    if (
      target.origin !== LOCAL_RETURN_BASE_ORIGIN ||
      target.username ||
      target.password ||
      target.pathname.startsWith("//")
    ) {
      return undefined;
    }
    const destination = `${target.pathname}${target.search}${target.hash}`;
    return new TextEncoder().encode(destination).byteLength <=
      MAX_LOCAL_RETURN_BYTES
      ? destination
      : undefined;
  } catch {
    return undefined;
  }
}

export function hostedLoginPath(returnPath?: string): string {
  const destination = sanitizeHostedLocalReturnPath(returnPath);
  return destination !== undefined
    ? `/auth/oidc/login?${new URLSearchParams({ return: destination })}`
    : "/auth/oidc/login";
}

export function signInFallbackHref(returnPath?: string): string {
  const destination = sanitizeHostedLocalReturnPath(returnPath);
  return destination !== undefined
    ? `/sign-in?return=${encodeURIComponent(destination)}`
    : "/sign-in";
}

function isHostedBrowserLoginJsonMediaType(
  contentType: string | null,
): boolean {
  const mediaType = (contentType ?? "")
    .split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  return (
    mediaType === "application/json" ||
    mediaType === HOSTED_BROWSER_LOGIN_ACCEPT
  );
}

function hasHostedBrowserLoginRuntime(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.locks?.request === "function" &&
    typeof fetch === "function" &&
    typeof location !== "undefined"
  );
}

export function canStartHostedBrowserLoginDirectly(): boolean {
  return isKnownSharedAuthRoutePresent() && hasHostedBrowserLoginRuntime();
}

function defaultNavigate(url: string, mode: "replace" | "assign"): void {
  if (typeof location === "undefined") return;
  if (mode === "replace") location.replace(url);
  else location.assign(url);
}

function parseHostedLoginDestination(payload: unknown): string {
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    throw new Error("Hosted login response must be a JSON object.");
  }
  const destination = (payload as { readonly location?: unknown }).location;
  if (typeof destination !== "string" || !destination) {
    throw new Error("Hosted login response did not include a destination.");
  }
  const target = new URL(destination);
  if (target.protocol !== "https:" || target.username || target.password) {
    throw new Error("Hosted login destination must be a credential-free HTTPS URL.");
  }
  return target.href;
}

export function startHostedBrowserLogin(
  options: HostedBrowserLoginOptions,
): Promise<void> {
  if (inflightLogin) return inflightLogin;
  const navigate = options.navigate ?? defaultNavigate;
  const directAllowed = options.assumeSharedAuthRoutePresent
    ? hasHostedBrowserLoginRuntime()
    : canStartHostedBrowserLoginDirectly();
  if (!directAllowed) {
    navigate(options.fallbackHref, "assign");
    return Promise.resolve();
  }

  ensurePageShowListener();
  const navigationMode = options.navigationMode ?? "replace";
  const timeoutMs = options.timeoutMs ?? HOSTED_BROWSER_LOGIN_TIMEOUT_MS;
  const postNavigateResetMs =
    options.postNavigateResetMs ?? HOSTED_BROWSER_LOGIN_POST_NAVIGATE_RESET_MS;
  let navigatedToIssuer = false;
  let cancelledByReset = false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  unrefTimer(timer);
  const cancelRun = () => {
    cancelledByReset = true;
    clearTimeout(timer);
    controller.abort();
  };
  cancelActiveLogin = cancelRun;

  const run = (async () => {
    try {
      const destination = await navigator.locks.request(
        HOSTED_BROWSER_LOGIN_LOCK,
        { signal: controller.signal },
        async () => {
          if (controller.signal.aborted) {
            throw new DOMException("Hosted login timed out.", "AbortError");
          }
          const res = await fetch(hostedLoginPath(options.returnPath), {
            headers: { accept: HOSTED_BROWSER_LOGIN_ACCEPT },
            credentials: "same-origin",
            redirect: "error",
            signal: controller.signal,
          });
          if (!res.ok) {
            throw new Error(`Hosted login failed (${res.status}).`);
          }
          if (
            !isHostedBrowserLoginJsonMediaType(res.headers.get("content-type"))
          ) {
            throw new Error("Hosted login response was not JSON.");
          }
          return parseHostedLoginDestination(await res.json());
        },
      );
      if (cancelledByReset) return;
      if (typeof destination !== "string") {
        throw new Error("Hosted login did not resolve a destination.");
      }
      clearTimeout(timer);
      navigate(destination, navigationMode);
      navigatedToIssuer = true;
    } catch {
      clearTimeout(timer);
      if (!cancelledByReset) {
        navigate(options.fallbackHref, "assign");
      }
    } finally {
      clearTimeout(timer);
      if (cancelActiveLogin === cancelRun) {
        cancelActiveLogin = undefined;
      }
    }
  })().finally(() => {
    if (inflightLogin !== run) return;
    if (!navigatedToIssuer || cancelledByReset) {
      inflightLogin = undefined;
      return;
    }
    if (postNavigateResetMs <= 0) {
      inflightLogin = undefined;
      return;
    }
    clearPostNavigateResetTimer();
    const graceTimer = setTimeout(() => {
      if (postNavigateResetTimer === graceTimer) {
        postNavigateResetTimer = undefined;
      }
      if (inflightLogin === run) {
        inflightLogin = undefined;
      }
    }, postNavigateResetMs);
    unrefTimer(graceTimer);
    postNavigateResetTimer = graceTimer;
  });

  inflightLogin = run;
  return run;
}

export function redirectToSignIn(
  returnPath: string,
  options?: { readonly directHostedLogin?: boolean },
): void {
  const fallbackHref = signInFallbackHref(returnPath);
  const directAllowed =
    options?.directHostedLogin === true
      ? hasHostedBrowserLoginRuntime()
      : options?.directHostedLogin === false
        ? false
        : canStartHostedBrowserLoginDirectly();
  if (directAllowed) {
    void startHostedBrowserLogin({
      returnPath,
      fallbackHref,
      assumeSharedAuthRoutePresent: true,
    });
    return;
  }
  defaultNavigate(fallbackHref, "assign");
}
