/**
 * OAuth callback handler (`/sign-in/callback`).
 *
 * Split from `SignInView.tsx` so cold `/sign-in` never downloads the upstream
 * OAuth callback exchange (`auth.ts` / `http.ts`) or signed-in `session.ts`.
 */
import { batch, createEffect, createSignal, on, onCleanup, onMount, Show } from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { setDocumentTitle, t } from "../../i18n/index.ts";
import { ApiError } from "../../lib/account-api-error.ts";
import { OfflineRouteError } from "../../lib/offline.ts";
import {
  completeUpstreamOAuth,
  recallOAuthProvider,
  recallOAuthReturnTo,
  safeOAuthReturnTo,
} from "../account/lib/auth.ts";
import { refreshSession } from "../account/lib/session.ts";
import "../../styles/sign-in.css";

const BARE_HTTP_STATUS_RE = /^[1-5]\d{2}\s+[A-Za-z][A-Za-z ]*$/u;
const BROWSER_NETWORK_ERROR_RE =
  /^(?:failed to fetch|load failed|networkerror when attempting to fetch resource|the internet connection appears to be offline|fetch failed|network request failed)\.?$/iu;
const GENERIC_API_BUCKET_RE =
  /^(?:internal(?: server)? error|invalid request|bad request|bad gateway|service unavailable|gateway timeout|request timed out|request failed|network error|unknown error|not found|session expired|unauthorized|forbidden)\.?$/iu;

function isOpaqueCallbackError(err: unknown, message: string): boolean {
  if (!message || message === "oauth flow was not started in this tab") {
    return true;
  }
  if (err instanceof ApiError) {
    if (err.isHttpStatusFallback || err.status === 0 || err.status >= 500) {
      return true;
    }
  }
  if (
    typeof DOMException !== "undefined" &&
    err instanceof DOMException &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  ) {
    return true;
  }
  if (err instanceof Error) {
    if (
      err.name === "AbortError" ||
      err.name === "TimeoutError" ||
      err.name === "SessionError" ||
      err.name === "DashboardBootstrapError" ||
      err.name === "SharedAuthSessionPreflightError" ||
      err.name === "ControlReadTransportError"
    ) {
      return true;
    }
    const status = (err as { readonly status?: unknown }).status;
    if (typeof status === "number" && (status === 0 || status >= 500)) {
      return true;
    }
  }
  return (
    BARE_HTTP_STATUS_RE.test(message) ||
    BROWSER_NETWORK_ERROR_RE.test(message) ||
    GENERIC_API_BUCKET_RE.test(message)
  );
}

/**
 * Public-slice-safe error mapper mirroring `friendlyError` opaque HTTP and
 * transport filtering without pulling `home`-slice keys into `/sign-in/callback`.
 */
export function signInErrorMessage(
  err: unknown,
  translate: typeof t = t,
): string {
  const isOffline =
    typeof navigator !== "undefined" && navigator.onLine === false;
  if (err instanceof OfflineRouteError) {
    return translate("errorBoundary.routeOffline");
  }
  const message =
    err instanceof Error ? err.message.replace(/\s+/gu, " ").trim() : "";
  if (isOffline && (BROWSER_NETWORK_ERROR_RE.test(message) || !message)) {
    return translate("errorBoundary.routeOffline");
  }
  const isZeroStatus =
    (err instanceof ApiError && err.status === 0) ||
    (typeof (err as { readonly status?: unknown } | null)?.status === "number" &&
      (err as { readonly status: number }).status === 0);
  if (isOpaqueCallbackError(err, message)) {
    return translate(
      isOffline && isZeroStatus
        ? "errorBoundary.routeOffline"
        : "auth.retryableCallbackFailure",
    );
  }
  return translate("auth.retryableCallbackFailureWithDetail", { message });
}

/**
 * OAuth callback handler. Completes the upstream OAuth round-trip, refreshes
 * the cookie session, then navigates to the preserved return path.
 */
export function SignInCallbackView() {
  onMount(() => setDocumentTitle(t("auth.processing")));
  const nav = useNavigate();
  const [params] = useSearchParams<{
    code?: string;
    state?: string;
    provider?: string;
  }>();
  const [error, setError] = createSignal<string | null>(null);
  const [recheckingSession, setRecheckingSession] = createSignal(false);
  let errorHeadingRef: HTMLHeadingElement | undefined;
  let returnTarget = "/";
  // The tab title is what a user sees after switching back from the provider
  // tab; leaving it at 「サインイン処理中…」 hid the failure. Move focus to
  // the error heading on transition into the error state so keyboard/SR users
  // retain context.
  createEffect(() => {
    if (error()) setDocumentTitle(t("auth.failed"));
  });
  createEffect(
    on(
      () => Boolean(error()) || recheckingSession(),
      (hasErrorPanel) => {
        if (!hasErrorPanel) return;
        queueMicrotask(() => {
          if (active && errorHeadingRef?.isConnected) {
            errorHeadingRef.focus({ preventScroll: true });
          }
        });
      },
    ),
  );
  const [retryHref, setRetryHref] = createSignal("/sign-in");
  let active = true;
  onCleanup(() => {
    active = false;
  });

  const navigateTo = (returnTo: string) => {
    const destination =
      returnTo === "/sign-in/callback" ||
      returnTo.startsWith("/sign-in/callback?") ||
      returnTo.startsWith("/sign-in/callback#")
        ? "/"
        : returnTo;
    if (requiresDocumentNavigation(destination)) {
      location.assign(destination);
      return;
    }
    nav(destination, { replace: true });
  };

  const recheckSession = async () => {
    if (recheckingSession()) return;
    batch(() => {
      setRecheckingSession(true);
      setError(null);
    });
    try {
      const session = await refreshSession();
      if (!active) return;
      if (session) {
        navigateTo(returnTarget);
        return;
      }
      setError(t("auth.passkeySessionFailed"));
    } catch (err) {
      if (!active) return;
      setError(signInErrorMessage(err));
    } finally {
      if (active) setRecheckingSession(false);
    }
  };

  onMount(() => {
    let intendedReturn = recallOAuthReturnTo();
    returnTarget = intendedReturn;
    setRetryHref(retryHrefFor(intendedReturn));
    const code = params.code;
    const state = params.state;
    // Upstream providers don't pass `provider` back in the URL — recall it
    // from sessionStorage (stashed by startUpstreamOAuth) and fall back to the
    // URL only if the SPA initiated the flow via a deep link.
    const provider = params.provider ?? recallOAuthProvider() ?? undefined;
    if (
      typeof code !== "string" ||
      !code ||
      typeof state !== "string" ||
      !state ||
      !provider
    ) {
      void refreshSession().then(
        (session) => {
          if (!active) return;
          if (session) {
            navigateTo(intendedReturn);
            return;
          }
          setError(t("auth.retryableCallbackFailure"));
        },
        () => {
          if (!active) return;
          setError(t("auth.retryableCallbackFailure"));
        },
      );
      return;
    }
    completeUpstreamOAuth(code, state, provider)
      .then(async ({ returnTo }: { returnTo: string }) => {
        intendedReturn = returnTo;
        returnTarget = returnTo;
        // Populate the session cache from the just-set HttpOnly cookie BEFORE
        // navigating; otherwise the next route's AuthGuard runs before the
        // /me roundtrip resolves and bounces back to /sign-in.
        const session = await refreshSession();
        if (!active) return;
        if (!session) {
          setRetryHref(retryHrefFor(intendedReturn));
          setError(t("auth.passkeySessionFailed"));
          return;
        }
        navigateTo(returnTo);
      })
      .catch(async (err: unknown) => {
        if (!active) return;
        // A page reload or double-callback after the single-use OAuth code was
        // already consumed may still have a valid HttpOnly session cookie.
        const recovered = await refreshSession().catch(() => null);
        if (!active) return;
        if (recovered) {
          navigateTo(intendedReturn);
          return;
        }
        setRetryHref(retryHrefFor(intendedReturn));
        setError(signInErrorMessage(err));
      });
  });

  return (
    <main class="auth-page">
      <Show
        when={!error() && !recheckingSession()}
        fallback={
          <div class="sign-in-panel">
            <h1 ref={errorHeadingRef} class="sign-in-title" tabindex="-1">
              {t("auth.failed")}
            </h1>
            <Show
              when={error()}
              fallback={
                <p class="sign-in-sub" role="status">
                  {t("auth.processing")}
                </p>
              }
            >
              {(message) => (
                <p class="sign-in-error" role="alert">
                  {message()}
                </p>
              )}
            </Show>
            <div class="sign-in-actions" style="display: flex; flex-wrap: wrap; gap: 12px; margin-top: 24px;">
              <a
                href={retryHref()}
                class="tg-btn tg-btn-primary"
              >
                {t("auth.backToSignIn")}
              </a>
              <button
                type="button"
                class="tg-btn tg-btn-secondary"
                aria-busy={recheckingSession() ? "true" : undefined}
                aria-disabled={recheckingSession() ? "true" : undefined}
                onClick={() => void recheckSession()}
              >
                {t("common.retry")}
              </button>
            </div>
          </div>
        }
      >
        <p class="auth-spinner" role="status">{t("auth.processing")}</p>
      </Show>
    </main>
  );
}

export default SignInCallbackView;

export function retryHrefFor(returnTo: string): string {
  const safe = safeOAuthReturnTo(returnTo);
  return safe === "/"
    ? "/sign-in"
    : `/sign-in?return=${encodeURIComponent(safe)}`;
}

export function requiresDocumentNavigation(returnTo: string): boolean {
  return returnTo === "/oauth" || returnTo.startsWith("/oauth/");
}
