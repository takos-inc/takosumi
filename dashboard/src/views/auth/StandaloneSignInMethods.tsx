/**
 * Standalone sign-in methods (OAuth providers, discoverable Passkey, and lazy
 * PasswordSignIn) for `/sign-in` when shared-account Hosted OIDC is absent.
 *
 * Split from `SignInView.tsx` so Hosted OIDC `/sign-in` stays 100% eager and
 * never downloads standalone OAuth/Passkey logic, `PasswordSignInLoadError`,
 * or `ArrowRight` / `KeyRound` icons.
 */
import {
  createSignal,
  ErrorBoundary,
  type JSX,
  lazy,
  onCleanup,
  onMount,
  Show,
  Suspense,
} from "solid-js";
import { useNavigate } from "@solidjs/router";
import { ArrowRight, KeyRound, LogIn } from "lucide-solid";
import type { TakosumiAccountsAuthProvider } from "@takosjp/takosumi-accounts-contract";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
  reloadForStaleAsset,
} from "../../lib/chunk-reload.ts";
import { safeOAuthReturnTo } from "../../lib/oauth-return-to.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";
import { failedRouteModule, routeModule } from "../../lib/route-module.ts";
import { HOSTED_BROWSER_LOGIN_POST_NAVIGATE_RESET_MS } from "../../lib/hosted-browser-login.ts";
import { type MessageKey, t } from "../../i18n/index.ts";
import type { PasswordCapability } from "../account/lib/password-auth.ts";
import type { PasskeySignInResult } from "./passkey-sign-in.ts";

type Provider = string;

const PasswordSignIn = lazy(routeModule(() => import("./PasswordSignIn.tsx")));
const loadAuthModule = routeModule(() => import("../account/lib/auth.ts"));
const loadPasskeyModule = routeModule(() => import("./passkey-sign-in.ts"));
const loadSessionModule = routeModule(
  () => import("../account/lib/session.ts"),
);

function SignInSpinner(props: { readonly size?: number }): JSX.Element {
  const size = () => props.size ?? 18;
  return (
    <span class="tg-spinner" aria-hidden="true">
      <svg
        width={size()}
        height={size()}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M21 12a9 9 0 1 1-6.219-8.56" />
      </svg>
    </span>
  );
}

function PasswordSignInLoadError(props: {
  readonly err: unknown;
  readonly reset: () => void;
}): JSX.Element {
  const unrequested = props.err instanceof OfflineRouteError;
  const staleAsset =
    !unrequested &&
    (Boolean(failedRouteModule(props.err)) || isLikelyStaleAssetError(props.err));
  if (!unrequested && !staleAsset) throw props.err;

  const offline = createOfflineState();
  if (staleAsset) {
    console.error("[dashboard] Password sign-in load error", props.err);
    if (!offline()) reloadForStaleAsset(props.err);
    onCleanup(() => cancelDashboardRecovery(props.err));
  }

  return (
    <div class="sign-in-notice sign-in-notice-warn" role="alert">
      <strong>
        {unrequested
          ? t(
              offline()
                ? "errorBoundary.offlineTitle"
                : "errorBoundary.routeReconnected",
            )
          : t("errorBoundary.title")}
      </strong>
      <Show when={!unrequested || offline()}>
        <span>
          {unrequested
            ? t("errorBoundary.routeOffline")
            : t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.body")}
        </span>
      </Show>
      <Show
        when={unrequested}
        fallback={
          <button
            type="button"
            class="sign-in-retry"
            disabled={offline() || checkingDashboardAsset(props.err)}
            aria-busy={checkingDashboardAsset(props.err) ? "true" : undefined}
            onClick={() => reloadDashboard(props.err)}
          >
            {t("errorBoundary.reload")}
          </button>
        }
      >
        <button
          type="button"
          class="sign-in-retry"
          disabled={offline()}
          onClick={() => props.reset()}
        >
          {t("errorBoundary.tryAgain")}
        </button>
      </Show>
    </div>
  );
}

function passkeyBrowserAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext !== false &&
    typeof PublicKeyCredential !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.credentials?.get === "function"
  );
}

export function requiresDocumentNavigation(returnTo: string): boolean {
  return returnTo === "/oauth" || returnTo.startsWith("/oauth/");
}

export interface StandaloneSignInMethodsProps {
  readonly providers: readonly TakosumiAccountsAuthProvider[];
  readonly providersLoadFailed: boolean;
  readonly passkeyAdvertised: boolean;
  readonly password: PasswordCapability | undefined;
  readonly returnTo: string | undefined;
}

export default function StandaloneSignInMethods(
  props: StandaloneSignInMethodsProps,
) {
  const nav = useNavigate();
  const [passwordPending, setPasswordPending] = createSignal(false);
  const [oauthPendingProvider, setOauthPendingProvider] = createSignal<
    Provider | undefined
  >(undefined);
  const oauthPending = () => oauthPendingProvider() !== undefined;
  const [passkeyPending, setPasskeyPending] = createSignal(false);
  const [passkeyError, setPasskeyError] = createSignal<MessageKey>();
  const [passkeyResult, setPasskeyResult] = createSignal<PasskeySignInResult>();
  const [startError, setStartError] = createSignal<string | null>(null);

  let passkeyController: AbortController | undefined;
  let postNavigateResetTimer: ReturnType<typeof setTimeout> | undefined;
  let staleError: unknown;
  let disposed = false;

  const clearStaleRecovery = () => {
    if (staleError !== undefined) {
      cancelDashboardRecovery(staleError);
      staleError = undefined;
    }
  };
  const triggerStaleRecovery = (error: unknown) => {
    clearStaleRecovery();
    staleError = error;
    reloadForStaleAsset(error);
  };
  const clearPostNavigateResetTimer = () => {
    if (postNavigateResetTimer !== undefined) {
      clearTimeout(postNavigateResetTimer);
      postNavigateResetTimer = undefined;
    }
  };
  const schedulePostNavigateReset = (reset: () => void) => {
    clearPostNavigateResetTimer();
    postNavigateResetTimer = setTimeout(() => {
      postNavigateResetTimer = undefined;
      if (!disposed) reset();
    }, HOSTED_BROWSER_LOGIN_POST_NAVIGATE_RESET_MS);
  };
  const restoreSignInChoices = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    clearPostNavigateResetTimer();
    clearStaleRecovery();
    passkeyController?.abort();
    setPasskeyPending(false);
    setPasskeyResult(undefined);
    setOauthPendingProvider(undefined);
  };

  onMount(() => {
    window.addEventListener("pageshow", restoreSignInChoices);
  });
  onCleanup(() => {
    disposed = true;
    clearPostNavigateResetTimer();
    clearStaleRecovery();
    passkeyController?.abort();
    window.removeEventListener("pageshow", restoreSignInChoices);
  });

  const isEnabled = (p: Provider): boolean =>
    props.providers.some((provider) => provider.id === p && provider.enabled);
  const canUsePasskey = () =>
    props.passkeyAdvertised && passkeyBrowserAvailable();
  const providerSubText = (p: Provider): string | undefined => {
    if (props.providersLoadFailed) return t("auth.providerRetryNeeded");
    return isEnabled(p) ? undefined : t("auth.providerUnavailable");
  };

  // Starting sign-in can fail before any navigation (most often: the page is
  // served over plain HTTP from a non-localhost address, where the browser
  // offers no crypto.subtle for PKCE). Say so instead of a dead button.
  const select = (p: Provider) => {
    if (!isEnabled(p) || passwordPending() || passkeyPending() || oauthPending()) return;
    setStartError(null);
    setOauthPendingProvider(p);
    let failed = false;
    void loadAuthModule()
      .then((auth) => {
        if (disposed) return;
        return auth.startUpstreamOAuth(p);
      })
      .catch((error) => {
        failed = true;
        clearPostNavigateResetTimer();
        if (!disposed) {
          setOauthPendingProvider(undefined);
          if (error instanceof OfflineRouteError) {
            setStartError(t("errorBoundary.routeOffline"));
          } else if (
            Boolean(failedRouteModule(error)) ||
            isLikelyStaleAssetError(error)
          ) {
            triggerStaleRecovery(error);
            setStartError(
              t(
                typeof navigator !== "undefined" && navigator.onLine === false
                  ? "errorBoundary.routeOffline"
                  : "errorBoundary.body",
              ),
            );
          } else {
            setStartError(
              globalThis.isSecureContext === false
                ? t("auth.startInsecureContext")
                : t("auth.startFailed"),
            );
          }
        }
      })
      .then(() => {
        if (!failed && !disposed) {
          schedulePostNavigateReset(() => setOauthPendingProvider(undefined));
        }
      });
  };

  const returnParam = () => props.returnTo;
  const startPasskey = async () => {
    if (!canUsePasskey() || passkeyPending() || passwordPending() || oauthPending()) return;
    const controller = new AbortController();
    passkeyController = controller;
    setPasskeyPending(true);
    setPasskeyError(undefined);
    let navigating = false;
    let passkeyModule: typeof import("./passkey-sign-in.ts") | undefined;
    try {
      const [loadedPasskey, { refreshSession }] = await Promise.all([
        loadPasskeyModule(),
        loadSessionModule(),
      ]);
      passkeyModule = loadedPasskey;
      if (controller.signal.aborted) return;
      const destination = safeOAuthReturnTo(returnParam());
      // If the assertion already set its HttpOnly cookie, retry only the
      // session read. Repeating complete would consume the challenge twice.
      const result = passkeyResult() ?? await loadedPasskey.signInWithPasskey(controller.signal);
      if (controller.signal.aborted) return;
      setPasskeyResult(result);
      const session = await refreshSession();
      if (controller.signal.aborted) return;
      if (!session || session.subject !== result.subject) {
        setPasskeyResult(undefined);
        setPasskeyError("auth.passkeySessionFailed");
        return;
      }
      if (requiresDocumentNavigation(destination)) {
        location.assign(destination);
        navigating = true;
        if (!disposed) {
          schedulePostNavigateReset(() => setPasskeyPending(false));
        }
      } else {
        nav(destination, { replace: true });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof OfflineRouteError) {
        setPasskeyError("errorBoundary.routeOffline");
      } else if (
        passkeyModule &&
        error instanceof passkeyModule.PasskeyCancelledError
      ) {
        setPasskeyError("auth.passkeyCancelled");
      } else if (
        passkeyModule &&
        error instanceof passkeyModule.PasskeyUnavailableError
      ) {
        setPasskeyError("auth.passkeyUnavailable");
      } else if (
        Boolean(failedRouteModule(error)) ||
        isLikelyStaleAssetError(error)
      ) {
        triggerStaleRecovery(error);
        setPasskeyError(
          typeof navigator !== "undefined" && navigator.onLine === false
            ? "errorBoundary.routeOffline"
            : "errorBoundary.body",
        );
      } else {
        setPasskeyError("auth.passkeyFailed");
      }
    } finally {
      if (!controller.signal.aborted && !navigating) setPasskeyPending(false);
      if (passkeyController === controller) passkeyController = undefined;
    }
  };

  return (
    <>
      <Show when={canUsePasskey() || props.providers.length > 0}>
        <div class="sign-in-buttons">
          <Show when={canUsePasskey()}>
            <button
              type="button"
              class="sign-in-btn"
              data-provider="passkey"
              disabled={passwordPending() || oauthPending()}
              aria-disabled={passkeyPending() || passwordPending() || oauthPending() ? "true" : undefined}
              aria-busy={passkeyPending() ? "true" : undefined}
              onClick={() => void startPasskey()}
            >
              <span class="sign-in-icon">
                <Show
                  when={passkeyPending()}
                  fallback={<KeyRound size={20} aria-hidden="true" />}
                >
                  <SignInSpinner size={18} />
                </Show>
              </span>
              <span class="sign-in-text">
                <span class="sign-in-label">{t(passkeyPending() ? "auth.processing" : "auth.passkeySignIn")}</span>
                <span class="sign-in-sub-text">{t("auth.passkeyExistingOnly")}</span>
              </span>
              <ArrowRight class="sign-in-arrow" size={16} aria-hidden="true" />
            </button>
          </Show>
          {props.providers.map((p) => (
            <button
              type="button"
              class="sign-in-btn"
              data-provider={p.id}
              disabled={!isEnabled(p.id) || passwordPending() || passkeyPending() || (oauthPending() && oauthPendingProvider() !== p.id)}
              aria-disabled={!isEnabled(p.id) || passwordPending() || passkeyPending() || oauthPending() ? "true" : undefined}
              aria-busy={oauthPendingProvider() === p.id ? "true" : undefined}
              onClick={() => select(p.id)}
            >
              <span class="sign-in-icon">
                <Show
                  when={oauthPendingProvider() === p.id}
                  fallback={<LogIn size={20} aria-hidden="true" />}
                >
                  <SignInSpinner size={18} />
                </Show>
              </span>
              <span class="sign-in-text">
                <span class="sign-in-label">
                  {oauthPendingProvider() === p.id
                    ? t("auth.processing")
                    : t("auth.continueWith", {
                        provider: p.label?.trim() || t("auth.singleSignOn"),
                      })}
                </span>
                <Show when={providerSubText(p.id)}>
                  {(subText) => <span class="sign-in-sub-text">{subText()}</span>}
                </Show>
              </span>
              <svg
                class="sign-in-arrow"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M9 18l6-6-6-6" />
              </svg>
            </button>
          ))}
        </div>
      </Show>
      <Show when={props.password?.enabled}>
        <ErrorBoundary
          fallback={(err, reset) => (
            <PasswordSignInLoadError err={err} reset={reset} />
          )}
        >
          <Suspense
            fallback={
              <p class="sign-in-checking">
                <SignInSpinner size={16} />
                {t("common.loading")}
              </p>
            }
          >
            <PasswordSignIn
              returnTo={returnParam()}
              disabled={passkeyPending() || oauthPending()}
              onPending={setPasswordPending}
            />
          </Suspense>
        </ErrorBoundary>
      </Show>
      <Show when={props.passkeyAdvertised && !passkeyBrowserAvailable()}>
        <p class="sign-in-sub-text">{t("auth.passkeyUnsupported")}</p>
      </Show>
      <Show when={passkeyError()}>
        {(key) => <p class="sign-in-error" role="alert">{t(key())}</p>}
      </Show>
      <Show when={startError()}>
        {(message) => (
          <p class="sign-in-error" role="alert">
            {message()}
          </p>
        )}
      </Show>
    </>
  );
}
