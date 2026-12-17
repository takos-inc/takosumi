/**
 * Lightweight sign-in redirect helpers shared by signed-in HTTP transports and
 * `AuthGuard`.
 *
 * Kept separate from `hosted-browser-login.ts` so already-authenticated routes
 * never bundle the Web Locks / OIDC JSON login handshake until a 401 or
 * unauthenticated session actually triggers a redirect.
 */
import { isKnownSharedAuthRoutePresent } from "./shared-auth-session-preflight.ts";

const LOCAL_RETURN_BASE_ORIGIN = "https://takosumi.invalid";
const MAX_LOCAL_RETURN_BYTES = 4096;

export function sanitizeHostedLocalReturnPath(
  value: string | undefined,
): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > MAX_LOCAL_RETURN_BYTES ||
    !/^\/(?!\/)[^\\\u0000-\u0020\u007f]*$/u.test(value)
  ) {
    return undefined;
  }
  try {
    const encoder = new TextEncoder();
    const target = new URL(value, LOCAL_RETURN_BASE_ORIGIN);
    // Dot-segment normalization must not produce a protocol-relative Location.
    if (
      encoder.encode(value).byteLength > MAX_LOCAL_RETURN_BYTES ||
      target.origin !== LOCAL_RETURN_BASE_ORIGIN ||
      target.username ||
      target.password ||
      target.pathname.startsWith("//")
    ) {
      return undefined;
    }
    const destination = `${target.pathname}${target.search}${target.hash}`;
    return encoder.encode(destination).byteLength <= MAX_LOCAL_RETURN_BYTES
      ? destination
      : undefined;
  } catch {
    return undefined;
  }
}

export function signInFallbackHref(returnPath?: string): string {
  const destination = sanitizeHostedLocalReturnPath(returnPath);
  return destination
    ? `/sign-in?return=${encodeURIComponent(destination)}`
    : "/sign-in";
}

export function hasHostedBrowserLoginRuntime(): boolean {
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

export function redirectToSignIn(
  returnPath: string,
  options?: { readonly directHostedLogin?: boolean },
): void {
  const fallbackHref = signInFallbackHref(returnPath);
  const fallback = () => {
    if (typeof location !== "undefined") location.assign(fallbackHref);
  };
  const direct = options?.directHostedLogin;
  if (
    direct === true
      ? hasHostedBrowserLoginRuntime()
      : direct !== false && canStartHostedBrowserLoginDirectly()
  ) {
    void import("./hosted-browser-login.ts")
      .then((mod) =>
        mod.startHostedBrowserLogin({
          returnPath,
          fallbackHref,
          assumeSharedAuthRoutePresent: true,
        }),
      )
      .catch(fallback);
    return;
  }
  fallback();
}
