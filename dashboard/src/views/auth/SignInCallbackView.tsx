/**
 * OAuth callback handler (`/sign-in/callback`).
 *
 * Split from `SignInView.tsx` so cold `/sign-in` never downloads the upstream
 * OAuth callback exchange (`auth.ts` / `http.ts`) or signed-in `session.ts`.
 */
import { createEffect, createSignal, onCleanup, onMount, Show } from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { setDocumentTitle, t } from "../../i18n/index.ts";
import {
  completeUpstreamOAuth,
  recallOAuthProvider,
  recallOAuthReturnTo,
  safeOAuthReturnTo,
} from "../account/lib/auth.ts";
import { refreshSession } from "../account/lib/session.ts";
import "../../styles/sign-in.css";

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
  // The tab title is what a user sees after switching back from the provider
  // tab; leaving it at 「サインイン処理中…」 hid the failure.
  createEffect(() => {
    if (error()) setDocumentTitle(t("auth.failed"));
  });
  const [retryHref, setRetryHref] = createSignal("/sign-in");
  let active = true;
  onCleanup(() => {
    active = false;
  });
  const signInErrorMessage = (err: unknown): string => {
    const message = err instanceof Error ? err.message.trim() : "";
    if (!message || message === "oauth flow was not started in this tab") {
      return t("auth.retryableCallbackFailure");
    }
    return t("auth.retryableCallbackFailureWithDetail", { message });
  };

  onMount(() => {
    let intendedReturn = recallOAuthReturnTo();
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
      setError(t("auth.retryableCallbackFailure"));
      return;
    }
    completeUpstreamOAuth(code, state, provider)
      .then(async ({ returnTo }: { returnTo: string }) => {
        intendedReturn = returnTo;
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
        if (requiresDocumentNavigation(returnTo)) {
          location.assign(returnTo);
          return;
        }
        nav(returnTo, { replace: true });
      })
      .catch((err: Error) => {
        if (!active) return;
        setRetryHref(retryHrefFor(intendedReturn));
        setError(signInErrorMessage(err));
      });
  });

  return (
    <main class="auth-page">
      <Show
        when={!error()}
        fallback={
          <div class="sign-in-panel">
            <h1 class="sign-in-title">{t("auth.failed")}</h1>
            <p class="sign-in-error" role="alert">
              {error()}
            </p>
            <a
              href={retryHref()}
              class="tg-btn tg-btn-primary"
              style="margin-top: 24px;"
            >
              {t("auth.backToSignIn")}
            </a>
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
