import { useLocation, useNavigate } from "@solidjs/router";
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  type JSX,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import {
  initialSessionOptions,
  onSessionInvalidationSignal,
  onSessionStateChange,
  readSessionState,
  refreshSessionAfterHomeReturn,
  refreshSessionState,
  suspendSessionRefreshWhileHomeIsHidden,
  type SessionError,
  type SessionRecord,
  type SessionState,
} from "../../lib/session.ts";
import { t } from "../../../../i18n/index.ts";
import Button from "../../../../components/ui/Button.tsx";
import { isHostedSessionUnavailable } from "../../../../lib/shared-auth-session-preflight.ts";
import { canStartHostedBrowserLoginDirectly } from "../../../../lib/sign-in-redirect.ts";
import { appPathForSignIn } from "../../../../lib/app-url.ts";

interface Props {
  children: (session: Accessor<SessionRecord>) => JSX.Element;
  loadingFallback?: JSX.Element;
  transportRecoveryLayout?: (body: JSX.Element) => JSX.Element;
  /** True when already mounted inside AppShell's `<main>` landmark. */
  insideMain?: boolean;
  revalidateOnReturn?: boolean;
}

type AuthState = Exclude<SessionState["kind"], "loading"> | "loading";

const SIGN_IN_RESET_MS = 12_000;

/**
 * Wraps an account screen that requires a signed-in account-plane session.
 * The document's startup indicator covers the first session read. If there
 * is no document indicator, show the local fallback. Only redirect when the
 * session read confirms the visitor is signed out.
 *
 * Ported from takosumi dashboard-ui/src/components/auth/AuthGuard.tsx. Gates
 * on the account-plane cookie session, which is distinct from the takos
 * product `useAuth()` session.
 */
export default function AuthGuard(props: Props) {
  const loc = useLocation();
  // Cache-first: the session is held module-side and survives navigation, so a
  // page change that already has a known session renders instantly instead of
  // re-probing /session/me and flashing a full-screen spinner every time.
  // App-owned screens need only the session. Legacy Workspace screens fetch
  // their own list without making it a prerequisite for signing in.
  const cached = readSessionState(initialSessionOptions);
  const [session, setSession] = createSignal<SessionRecord | null>(
    cached.kind === "authenticated" ? cached.session : null,
  );
  const sessionOwner = createMemo(() => {
    const current = session();
    return current ? JSON.stringify([current.subject, current.primaryAccountId ?? null]) : undefined;
  });
  const [state, setState] = createSignal<AuthState>(
    cached.kind === "authenticated" ? "authenticated" : cached.kind,
  );
  const [hadAuthenticatedSession, setHadAuthenticatedSession] = createSignal(
    cached.kind === "authenticated",
  );
  const [failure, setFailure] = createSignal<SessionError | null>(
    cached.kind === "maintenance" || cached.kind === "error"
      ? cached.error
      : null,
  );
  const [redirectingToLogin, setRedirectingToLogin] = createSignal(false);
  const [signingIn, setSigningIn] = createSignal(false);
  const [retrying, setRetrying] = createSignal(false);
  const [offline, setOffline] = createSignal(
    typeof navigator !== "undefined" && navigator.onLine === false,
  );
  const nav = useNavigate();
  let active = true;
  let foregroundCheck = 0;
  let signInResetTimer: ReturnType<typeof setTimeout> | undefined;
  let errorHeadingRef: HTMLHeadingElement | undefined;
  const clearSigningIn = () => {
    if (signInResetTimer !== undefined) {
      clearTimeout(signInResetTimer);
      signInResetTimer = undefined;
    }
    setSigningIn(false);
  };
  const scheduleSigningInReset = () => {
    if (signInResetTimer !== undefined) clearTimeout(signInResetTimer);
    signInResetTimer = setTimeout(() => {
      signInResetTimer = undefined;
      if (active) setSigningIn(false);
    }, SIGN_IN_RESET_MS);
  };
  const canSignInAgain = () => isHostedSessionUnavailable(failure()?.cause);
  const withRecoveryLayout = (body: JSX.Element) =>
    hadAuthenticatedSession() && failure()?.status === 0 && props.transportRecoveryLayout
      ? props.transportRecoveryLayout(body)
      : body;

  const redirectToSignIn = (preserveReturn: boolean): void => {
    if (!preserveReturn) {
      setRedirectingToLogin(false);
      clearSigningIn();
      // Keep the explicit sign-out path local so it cannot start another issuer login.
      nav("/sign-in", { replace: true });
      return;
    }
    const returnPath = appPathForSignIn(loc);
    const target = "/sign-in?return=" + encodeURIComponent(returnPath);
    if (canStartHostedBrowserLoginDirectly()) {
      setRedirectingToLogin(true);
      void import("../../../../lib/hosted-browser-login.ts")
        .then(({ startHostedBrowserLogin }) => {
          if (!active || !redirectingToLogin()) return;
          return startHostedBrowserLogin({ returnPath, fallbackHref: target });
        })
        .catch(() => {
          if (!active || !redirectingToLogin()) return;
          window.location.assign(target);
        });
      return;
    }
    // A pending install must reach the owning server's login route; SPA
    // navigation would render the legacy sign-in screen instead.
    window.location.assign(target);
  };

  const applyState = (
    next: SessionState,
    preserveReturn: boolean,
  ): void => {
    if (next.kind === "loading") {
      setRedirectingToLogin(false);
      clearSigningIn();
      setSession(null);
      setState("loading");
      return;
    }
    setRetrying(false);
    setFailure(
      next.kind === "maintenance" || next.kind === "error"
        ? next.error
        : null,
    );
    if (next.kind === "authenticated") {
      setRedirectingToLogin(false);
      clearSigningIn();
      setHadAuthenticatedSession(true);
      setSession(next.session);
      setState("authenticated");
      return;
    }
    setSession(null);
    setState(next.kind);
    if (next.kind === "unauthenticated") {
      setHadAuthenticatedSession(false);
      redirectToSignIn(preserveReturn);
    } else {
      setRedirectingToLogin(false);
      clearSigningIn();
    }
  };

  const signInAgain = (): void => {
    if (signingIn() || retrying() || offline()) return;
    setSigningIn(true);
    scheduleSigningInReset();
    redirectToSignIn(true);
  };

  const retrySession = (): void => {
    if (signingIn() || retrying()) return;
    const check = ++foregroundCheck;
    const keepRecoveryMounted =
      state() === "maintenance" || state() === "error";
    if (keepRecoveryMounted) {
      setRetrying(true);
    } else {
      applyState({ kind: "loading" }, false);
    }
    void refreshSessionState(initialSessionOptions).then((next) => {
      if (!active || check !== foregroundCheck) return;
      applyState(next, true);
    });
  };

  createEffect(
    on(
      () => state() === "maintenance" || state() === "error",
      (inRecovery) => {
        if (!inRecovery || typeof document === "undefined") return;
        queueMicrotask(() => {
          if (!active || !errorHeadingRef?.isConnected) return;
          const activeEl = document.activeElement;
          if (
            activeEl &&
            activeEl !== document.body &&
            activeEl !== document.documentElement
          ) {
            return;
          }
          errorHeadingRef.focus({ preventScroll: true });
        });
      },
    ),
  );

  onMount(() => {
    let returnVerification: AbortController | undefined;
    let releaseWhileHidden: (() => void) | undefined;
    const releaseHiddenVerification = () => {
      releaseWhileHidden?.();
      releaseWhileHidden = undefined;
    };
    const quietlyVerify = (): Promise<void> | undefined => {
      if (document.visibilityState === "hidden" || (state() !== "authenticated" && state() !== "loading")) return;
      returnVerification?.abort();
      const verification = new AbortController();
      returnVerification = verification;
      return refreshSessionAfterHomeReturn(verification.signal).catch(() => undefined).then(() => undefined).finally(() => {
        if (returnVerification === verification) returnVerification = undefined;
      });
    };
    const offInvalidationSignal = onSessionInvalidationSignal(quietlyVerify);
    if (typeof window !== "undefined") {
      const updateOffline = () => {
        const isOffline =
          typeof navigator !== "undefined" && navigator.onLine === false;
        setOffline(isOffline);
        if (isOffline && signingIn()) clearSigningIn();
      };
      const onPageShow = (event: PageTransitionEvent) => {
        updateOffline();
        if (event.persisted && signingIn()) {
          clearSigningIn();
          retrySession();
          return;
        }
        if (!event.persisted || !redirectingToLogin()) return;
        setRedirectingToLogin(false);
        retrySession();
      };
      window.addEventListener("online", updateOffline);
      window.addEventListener("offline", updateOffline);
      window.addEventListener("pageshow", onPageShow);
      onCleanup(() => {
        window.removeEventListener("online", updateOffline);
        window.removeEventListener("offline", updateOffline);
        window.removeEventListener("pageshow", onPageShow);
      });
    }
    if (props.revalidateOnReturn) {
      let wasVisible = document.visibilityState !== "hidden";
      const visibilityChanged = () => {
        const visible = document.visibilityState !== "hidden";
        if (visible === wasVisible) return;
        wasVisible = visible;
        returnVerification?.abort();
        returnVerification = undefined;
        if (state() !== "authenticated" && state() !== "loading") {
          releaseHiddenVerification();
          return;
        }
        if (!visible) {
          releaseWhileHidden = suspendSessionRefreshWhileHomeIsHidden();
          return;
        }
        const releasePreviousHidden = releaseWhileHidden;
        releaseWhileHidden = undefined;
        // Revalidate quietly in the background without unmounting or blanking
        // the protected route. If the session signed out or switched accounts,
        // applyState / keyed sessionOwner swaps the tree cleanly.
        void quietlyVerify()?.finally(() => releasePreviousHidden?.());
      };
      document.addEventListener("visibilitychange", visibilityChanged);
      onCleanup(() => {
        returnVerification?.abort();
        returnVerification = undefined;
        releaseHiddenVerification();
        document.removeEventListener("visibilitychange", visibilityChanged);
      });
    }
    onCleanup(() => offInvalidationSignal());
    // With a cached session we already render the page; readSession() above has
    // already scheduled a quiet background refresh if it was stale, and
    // onSessionChange reacts if it changed. Only block on the probe when there
    // is no session yet (genuine first load / signed out).
    if (cached.kind !== "loading") {
      if (cached.kind === "unauthenticated") redirectToSignIn(true);
      return;
    }
    const check = ++foregroundCheck;
    void refreshSessionState(initialSessionOptions).then((next) => {
      if (!active || check !== foregroundCheck) return;
      applyState(next, true);
    });
  });

  const off = onSessionStateChange((next) => {
    // The mount/retry promise owns the redirect when a foreground probe runs.
    // A background probe can reject a cached session while a route is open.
    // Sign-out and local clears leave sign-in to the explicit login action.
    if (next.kind === "unauthenticated" && (state() === "loading" || retrying())) return;
    applyState(next, next.kind === "unauthenticated" && next.preserveReturn !== false);
  });
  onCleanup(() => {
    active = false;
    foregroundCheck += 1;
    clearSigningIn();
    off();
  });

  const loading = () => props.loadingFallback ?? (
    <div class="auth-loading" role="status" aria-label={t("common.loading")}>
      <span class="tg-spinner" aria-hidden="true" />
    </div>
  );
  return (
    <Switch>
      <Match when={state() === "loading"}>
        {typeof document !== "undefined" && document.getElementById("dashboard-boot-loading")
          ? null : withRecoveryLayout(loading())}
      </Match>
      <Match when={state() === "unauthenticated" && redirectingToLogin()}>
        {typeof document !== "undefined" && document.getElementById("dashboard-boot-loading")
          ? null : withRecoveryLayout(loading())}
      </Match>
      <Match when={state() === "maintenance" || state() === "error"}>
        {(() => {
          const panel = (
            <div class="sign-in-panel notfound-panel">
              <h1 ref={errorHeadingRef} class="sign-in-title" tabindex="-1">
                {offline()
                  ? t("errorBoundary.offlineTitle")
                  : canSignInAgain()
                    ? t("auth.sessionCouldNotVerify")
                    : state() === "maintenance"
                      ? t("auth.sessionMaintenanceTitle")
                      : t("errorBoundary.title")}
              </h1>
              <p class="sign-in-sub">
                {offline()
                  ? t("errorBoundary.routeOffline")
                  : canSignInAgain()
                    ? t("auth.sessionSignInAgainHint")
                    : state() === "maintenance"
                      ? t("auth.sessionMaintenanceBody")
                      : t("errorBoundary.body")}
              </p>
              <Show when={canSignInAgain()}>
                <Button
                  variant="secondary"
                  type="button"
                  busy={signingIn()}
                  disabled={retrying()}
                  aria-disabled={offline() ? "true" : undefined}
                  onClick={signInAgain}
                >
                  {t("auth.sessionSignInAgain")}
                </Button>
              </Show>
              <Button
                variant="primary"
                type="button"
                busy={retrying()}
                disabled={signingIn()}
                onClick={retrySession}
              >
                {t("common.retry")}
              </Button>
              <Show when={failure()?.status && failure()!.status > 0}>
                <span class="sr-only" aria-live="polite">
                  {failure()!.status}
                </span>
              </Show>
            </div>
          );
          return withRecoveryLayout(
            props.insideMain ? (
              <div class="auth-page">{panel}</div>
            ) : (
              <main class="auth-page">{panel}</main>
            ),
          );
        })()}
      </Match>
      <Match when={state() === "authenticated" && session()}>
        {(s) => (
          <Show when={sessionOwner()} keyed>
            {(owner) => {
              // Keep revalidated fields live in this subtree without letting
              // its accessor cross the identity boundary during an update.
              const current = createMemo(
                (previous: SessionRecord) => sessionOwner() === owner ? s() : previous,
                s(),
              );
              return props.children(current);
            }}
          </Show>
        )}
      </Match>
    </Switch>
  );
}
