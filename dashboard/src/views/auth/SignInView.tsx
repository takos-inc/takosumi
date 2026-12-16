/**
 * Public sign-in screen (`/sign-in`), i18n-ed.
 *
 * A shared-account RP exposes one server-owned login action. Only explicit
 * route absence uses `GET /api/v1/auth/providers` (operator config); unknown
 * health fails closed. Passkey appears only when the issuer advertises it and
 * this browser can request a WebAuthn assertion.
 *
 * Keeps `/sign-in` decoupled from signed-in `session`, `shell-tools`,
 * `controls`, `api.ts`/`http.ts`, `PasswordSignIn`, `passkey-sign-in`, and
 * `SignInCallbackView` (split into `./SignInCallbackView.tsx`).
 */
import {
  createResource,
  createSignal,
  ErrorBoundary,
  type JSX,
  lazy,
  onCleanup,
  onMount,
  Show,
  Suspense,
} from "solid-js";
import { useNavigate, useSearchParams } from "@solidjs/router";
import { ArrowRight, KeyRound, LogIn, Monitor, Moon, Sun } from "lucide-solid";
import type {
  TakosumiAccountsAuthProvider,
  TakosumiAccountsAuthProvidersResponse,
} from "@takosjp/takosumi-accounts-contract";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
  reloadForStaleAsset,
} from "../../lib/chunk-reload.ts";
import type { InstallReturnContext } from "../../lib/install-return-context.ts";
import { safeOAuthReturnTo } from "../../lib/oauth-return-to.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";
import { failedRouteModule, routeModule } from "../../lib/route-module.ts";
import { probeInitialSharedAuthSession } from "../../lib/shared-auth-session-preflight.ts";
import {
  canStartHostedBrowserLoginDirectly,
  HOSTED_BROWSER_LOGIN_POST_NAVIGATE_RESET_MS,
  hostedLoginPath,
  startHostedBrowserLogin,
} from "../../lib/hosted-browser-login.ts";
import {
  loadPlatformContributions,
  platformContributionsForSlot,
} from "../../lib/platform-contributions.ts";
import {
  setThemePreference,
  themePreference,
  type ThemePreference,
} from "../../lib/theme.ts";
import {
  dashboardProductName,
  initializeTakosumiRuntimeCapabilities,
  isSharedAuthSessionExplicitlyAbsent,
} from "../../lib/runtime-capabilities.ts";
import { type MessageKey, setDocumentTitle, t } from "../../i18n/index.ts";
import LogoMark from "../account/components/brand/LogoMark.tsx";
import type { PasswordCapability } from "../account/lib/password-auth.ts";
import type { PasskeySignInResult } from "./passkey-sign-in.ts";
import "../../styles/sign-in.css";

type Provider = string;

const AUTH_PROVIDERS_PATH = "/api/v1/auth/providers";

const PasswordSignIn = lazy(routeModule(() => import("./PasswordSignIn.tsx")));
const loadAuthModule = routeModule(() => import("../account/lib/auth.ts"));
const loadPasskeyModule = routeModule(() => import("./passkey-sign-in.ts"));
const loadSessionModule = routeModule(
  () => import("../account/lib/session.ts"),
);

const THEME_LABEL_KEY: Record<ThemePreference, MessageKey> = {
  system: "theme.system",
  light: "theme.light",
  dark: "theme.dark",
};

const THEME_ICON: Record<ThemePreference, () => JSX.Element> = {
  system: () => <Monitor size={16} aria-hidden="true" />,
  light: () => <Sun size={16} aria-hidden="true" />,
  dark: () => <Moon size={16} aria-hidden="true" />,
};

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

async function fetchAuthProviders(): Promise<TakosumiAccountsAuthProvidersResponse> {
  const res = await fetch(AUTH_PROVIDERS_PATH, {
    method: "GET",
    headers: { accept: "application/json" },
    credentials: "include",
  });
  const ct = res.headers.get("content-type") ?? "";
  const data = ct.includes("application/json")
    ? ((await res.json().catch(() => undefined)) as unknown)
    : undefined;
  if (
    !res.ok ||
    typeof data !== "object" ||
    data === null ||
    !Array.isArray((data as { readonly providers?: unknown }).providers)
  ) {
    throw new Error(`Failed to load auth providers (${res.status}).`);
  }
  return data as TakosumiAccountsAuthProvidersResponse;
}

// Signing in always starts from an explicit action. Arriving at /sign-in must
// never begin an upstream OAuth round-trip on its own: the upstream IdP session
// outlives our cookie, so an automatic start silently re-authenticates whoever
// that session belongs to - including someone who just signed out, and
// including a different account than the one the visitor expected.
export function SignInPanel() {
  const nav = useNavigate();
  const [platformContributions] = createResource(loadPlatformContributions);
  const termsContribution = () =>
    platformContributionsForSlot(platformContributions(), "legal.terms")[0];
  const privacyContribution = () =>
    platformContributionsForSlot(platformContributions(), "legal.privacy")[0];
  const supportContribution = () =>
    platformContributionsForSlot(platformContributions(), "legal.support")[0];
  const termsHref = () => termsContribution()?.href ?? "/legal/terms-of-service";
  const privacyHref = () =>
    privacyContribution()?.href ?? "/legal/privacy-policy";
  const supportHref = () => supportContribution()?.href ?? "/support";
  const [params] = useSearchParams<{
    return?: string;
    return_to?: string;
  }>();
  // Start all-disabled and flip on by operator config: failing closed means we
  // never briefly render an enabled button that the backend would 503.
  const [providers, setProviders] = createSignal<
    readonly TakosumiAccountsAuthProvider[]
  >([]);
  const [providersLoaded, setProvidersLoaded] = createSignal(false);
  const [providersLoadFailed, setProvidersLoadFailed] = createSignal(false);
  const [sharedAuth, setSharedAuth] = createSignal(false);
  const [sharedSignInPending, setSharedSignInPending] = createSignal(false);
  const [password, setPassword] = createSignal<PasswordCapability>();
  const [passwordPending, setPasswordPending] = createSignal(false);
  const [oauthPendingProvider, setOauthPendingProvider] = createSignal<Provider | undefined>(undefined);
  const oauthPending = () => oauthPendingProvider() !== undefined;
  const [passkeyAdvertised, setPasskeyAdvertised] = createSignal(false);
  const [passkeyPending, setPasskeyPending] = createSignal(false);
  const [passkeyError, setPasskeyError] = createSignal<MessageKey>();
  const [passkeyResult, setPasskeyResult] = createSignal<PasskeySignInResult>();
  let passkeyController: AbortController | undefined;
  let postNavigateResetTimer: ReturnType<typeof setTimeout> | undefined;
  let staleError: unknown;
  let disposed = false;
  let headingRef: HTMLHeadingElement | undefined;
  let providerCheck = 0;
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
    setSharedSignInPending(false);
  };
  onCleanup(() => {
    disposed = true;
    clearPostNavigateResetTimer();
    clearStaleRecovery();
    providerCheck += 1;
    passkeyController?.abort();
    window.removeEventListener("pageshow", restoreSignInChoices);
  });

  const loadProviders = () => {
    const check = ++providerCheck;
    setProvidersLoaded(false);
    setProvidersLoadFailed(false);
    setProviders([]);
    setSharedAuth(false);
    setSharedSignInPending(false);
    setPassword(undefined);
    setPasskeyAdvertised(false);
    void initializeTakosumiRuntimeCapabilities()
      .then(async (capabilities) => {
        if (!capabilities) throw new Error("Takosumi discovery is unavailable");
        if (check !== providerCheck) return;
        const { route } = await probeInitialSharedAuthSession(undefined, {
          capabilityDeclaredAbsent: isSharedAuthSessionExplicitlyAbsent(),
        });
        if (check !== providerCheck) return;
        if (route === "present") {
          // Presence selects the login entrypoint; it grants no session or
          // permission. Only the visitor's explicit action starts the RP.
          setSharedAuth(true);
        } else {
          const res = await fetchAuthProviders();
          if (check !== providerCheck) return;
          setProviders(res.providers.filter(isDashboardOAuthProvider));
          setPasskeyAdvertised(res.providers.some(isEnabledDashboardPasskey));
          setPassword(res.password?.enabled === true ? res.password : undefined);
        }
        setProvidersLoaded(true);
      })
      .catch(() => {
        if (check !== providerCheck) return;
        // Availability unreadable → every method stays disabled with the
        // retry hint instead of a button that would 503.
        setProvidersLoadFailed(true);
        setProvidersLoaded(true);
      });
  };

  const retryProviderCheck = () => {
    headingRef?.focus();
    loadProviders();
  };

  onMount(() => {
    window.addEventListener("pageshow", restoreSignInChoices);
    loadProviders();
  });

  const isEnabled = (p: Provider): boolean =>
    providers().some((provider) => provider.id === p && provider.enabled);
  const canUsePasskey = () => passkeyAdvertised() && passkeyBrowserAvailable();
  const hasEnabledProvider = (): boolean =>
    sharedAuth() || password()?.enabled === true || canUsePasskey() || providers().some((provider) => provider.enabled);
  const providerSubText = (p: Provider): string | undefined => {
    if (providersLoadFailed()) return t("auth.providerRetryNeeded");
    return isEnabled(p) ? undefined : t("auth.providerUnavailable");
  };

  // Starting sign-in can fail before any navigation (most often: the page is
  // served over plain HTTP from a non-localhost address, where the browser
  // offers no crypto.subtle for PKCE). Say so instead of a dead button.
  const [startError, setStartError] = createSignal<string | null>(null);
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

  const returnParam = () => params.return || params.return_to;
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
  const sharedSignInHref = () => hostedLoginPath(returnParam());
  const installReturnTarget = () => {
    const raw = returnParam();
    if (!raw) return undefined;
    const safe = safeOAuthReturnTo(raw);
    return safe.startsWith("/new?") ? safe : undefined;
  };
  const [pendingInstallResource] = createResource(
    installReturnTarget,
    async (safePath): Promise<InstallReturnContext | undefined> => {
      try {
        const { installReturnContext } = await import(
          "../../lib/install-return-context.ts"
        );
        return installReturnContext(safePath);
      } catch {
        return undefined;
      }
    },
  );
  // Read `.state` and `.error` before `.latest` so an async install-context
  // chunk never suspends `/sign-in` (without pulling `shell-tools`'s helper),
  // while keeping `.latest` tracked for reactive updates.
  const pendingInstall = (): InstallReturnContext | undefined => {
    if (!installReturnTarget()) return undefined;
    return pendingInstallResource.state === "ready" &&
      !pendingInstallResource.error
      ? pendingInstallResource.latest
      : undefined;
  };
  const pendingInstallDetails = () => {
    const ctx = pendingInstall();
    if (!ctx) return "";
    return [
      ctx.displayRef
        ? t("auth.installContextRef", { ref: ctx.displayRef })
        : t("auth.installContextDefaultRef"),
      ctx.path && ctx.path !== "." ? ctx.path : t("auth.installContextRootPath"),
    ].join(" / ");
  };
  const noProvidersMessage = () =>
    t(
      pendingInstall()
        ? "auth.noProvidersMessageWithInstall"
        : "auth.noProvidersMessage",
    );
  const providersLoadFailedMessage = () =>
    t(
      pendingInstall()
        ? "auth.providersLoadFailedMessageWithInstall"
        : "auth.providersLoadFailedMessage",
    );

  return (
    <div class="sign-in-panel">
      {/* The brand above already names the product; the heading says what
          signing in is for, and keeps a pending install in view. */}
      <h1 ref={headingRef} class="sign-in-title" tabindex="-1">
        {pendingInstall() ? t("auth.installSignInTitle") : t("auth.signIn")}
      </h1>
      <p class="sign-in-sub">
        {pendingInstall()
          ? t("auth.installSignInSub", { name: pendingInstall()!.label })
          : t("auth.signInSub")}
      </p>
      <Show when={pendingInstall()}>
        <div
          class="sign-in-return-context"
          aria-label={t("auth.installContextAria")}
        >
          <span class="sign-in-return-kicker">
            {t("auth.installContextKicker")}
          </span>
          <strong class="sign-in-return-title">
            {pendingInstall()?.label ?? t("auth.installContextTitle")}
          </strong>
          <span class="sign-in-return-detail">{pendingInstallDetails()}</span>
        </div>
      </Show>
      <div class="sign-in-buttons">
        <Show when={!providersLoaded()}>
          <p class="sign-in-checking">
            <SignInSpinner size={16} />
            {t("auth.providerChecking")}
          </p>
        </Show>
        <Show when={sharedAuth()}>
          {/* A non-empty target opts out of the router's SPA interception. */}
          <a
            href={sharedSignInHref()}
            target="_self"
            class="sign-in-btn"
            aria-disabled={sharedSignInPending() ? "true" : undefined}
            aria-busy={sharedSignInPending() ? "true" : undefined}
            onClick={(event) => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              ) {
                return;
              }
              if (!canStartHostedBrowserLoginDirectly()) return;
              event.preventDefault();
              if (sharedSignInPending()) return;
              setSharedSignInPending(true);
              void startHostedBrowserLogin({
                returnPath: returnParam(),
                fallbackHref: sharedSignInHref(),
                navigationMode: "assign",
              }).finally(() => {
                if (!disposed) {
                  schedulePostNavigateReset(() => setSharedSignInPending(false));
                }
              });
            }}
          >
            <span class="sign-in-icon">
              <Show
                when={sharedSignInPending()}
                fallback={<LogIn size={20} aria-hidden="true" />}
              >
                <SignInSpinner size={18} />
              </Show>
            </span>
            <span class="sign-in-text">
              <span class="sign-in-label">
                {t(sharedSignInPending() ? "auth.processing" : "auth.signIn")}
              </span>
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
          </a>
        </Show>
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
        {providers().map((p) => (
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
      <Show when={password()?.enabled}>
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
            <PasswordSignIn returnTo={returnParam()} disabled={passkeyPending() || oauthPending()} onPending={setPasswordPending} />
          </Suspense>
        </ErrorBoundary>
      </Show>
      <Show when={passkeyAdvertised() && !passkeyBrowserAvailable()}>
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
      {/* Persistent polite region: both notices below are conditionally
          mounted, and a role=status inserted together with its text can go
          unannounced. Announce whichever notice is active here, and leave the
          visible boxes as plain (roleless) content. */}
      <p class="sr-only" role="status" aria-live="polite">
        <Show when={!providersLoaded()}>
          {t("auth.providerChecking")}
        </Show>
        <Show when={providersLoaded() && providersLoadFailed()}>
          {t("auth.providersLoadFailedTitle")} {providersLoadFailedMessage()}
        </Show>
        <Show
          when={
            providersLoaded() && !providersLoadFailed() && !hasEnabledProvider()
          }
        >
          {t("auth.noProvidersTitle")} {noProvidersMessage()}
        </Show>
      </p>
      <Show when={providersLoaded() && providersLoadFailed()}>
        <div class="sign-in-notice sign-in-notice-warn">
          <strong>{t("auth.providersLoadFailedTitle")}</strong>
          <span>{providersLoadFailedMessage()}</span>
          <button type="button" class="sign-in-retry" onClick={retryProviderCheck}>
            {t("auth.retryProviderCheck")}
          </button>
        </div>
      </Show>
      <Show
        when={
          providersLoaded() && !providersLoadFailed() && !hasEnabledProvider()
        }
      >
        <div class="sign-in-notice">
          <strong>{t("auth.noProvidersTitle")}</strong>
          <span>{noProvidersMessage()}</span>
          <button type="button" class="sign-in-retry" onClick={retryProviderCheck}>
            {t("auth.retryProviderCheck")}
          </button>
        </div>
      </Show>
      <p class="sign-in-terms">
        {/* No hardcoded space between fragments: JA joins without one and
            the EN values carry their own spacing. */}
        {t("auth.termsPrefix")}
        {/*
          Solid Router intercepts same-origin anchors unless they have a
          target. `_self` deliberately keeps these documents in the current
          tab while opting them into the browser's normal navigation path.
          Keep these as native anchors so keyboard activation remains
          available even when the legal document is served by the host.
        */}
        <a href={termsHref()} target="_self" class="link">
          {t("auth.termsOfService")}
        </a>
        {t("auth.and")}
        <a href={privacyHref()} target="_self" class="link">
          {t("auth.privacyPolicy")}
        </a>
        {t("auth.termsSuffix")}
      </p>
      <p class="sign-in-support">
        <a href={supportHref()} target="_self" class="link">
          {t("auth.support")}
        </a>
      </p>
    </div>
  );
}

function BrandLogoMark() {
  return (
    <span class="auth-brand-mark" aria-hidden="true">
      <LogoMark size={48} title={dashboardProductName()} />
    </span>
  );
}

function ThemeSwitcher() {
  return (
    <div class="auth-theme-switcher" role="group" aria-label={t("shell.theme")}>
      {(["system", "light", "dark"] as const).map((theme) => (
        <button
          type="button"
          class="auth-theme-btn"
          classList={{ active: themePreference() === theme }}
          aria-label={t(THEME_LABEL_KEY[theme])}
          aria-pressed={themePreference() === theme}
          title={t(THEME_LABEL_KEY[theme])}
          onClick={() => setThemePreference(theme)}
        >
          {THEME_ICON[theme]()}
        </button>
      ))}
    </div>
  );
}

/** Sign-in page wrapper (brand + panel). */
export default function SignInView() {
  onMount(() => setDocumentTitle(t("auth.signIn")));
  return (
    <main class="auth-page">
      <div class="auth-flow">
        <a href="/" class="auth-brand">
          <BrandLogoMark />
          <span class="auth-brand-text">{dashboardProductName()}</span>
        </a>
        <SignInPanel />
        <ThemeSwitcher />
      </div>
    </main>
  );
}

export function requiresDocumentNavigation(returnTo: string): boolean {
  return returnTo === "/oauth" || returnTo.startsWith("/oauth/");
}

function isDashboardOAuthProvider(
  provider: TakosumiAccountsAuthProvider,
): boolean {
  return provider.protocol.trim().toLowerCase() !== "webauthn";
}

function isEnabledDashboardPasskey(provider: TakosumiAccountsAuthProvider): boolean {
  return provider.id === "passkey" && provider.enabled && provider.protocol.trim().toLowerCase() === "webauthn";
}
