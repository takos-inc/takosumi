import {
  createResource,
  createSignal,
  ErrorBoundary,
  lazy,
  onCleanup,
  Show,
  Suspense,
} from "solid-js";
import type { TakosumiAccountsAuthProvidersResponse } from "@takosjp/takosumi-accounts-contract";
import { Button, Toast } from "../../../components/ui/index.ts";
import { type MessageKey, t } from "../../../i18n/index.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
  reloadForStaleAsset,
} from "../../../lib/chunk-reload.ts";
import { createOfflineState, OfflineRouteError } from "../../../lib/offline.ts";
import { settledOrUndefined } from "../../../lib/resource-read.ts";
import { failedRouteModule, routeModule } from "../../../lib/route-module.ts";
import { ApiError, apiFetch } from "../lib/http.ts";
import { AUTH_PROVIDERS } from "../lib/paths.ts";
import { readSignInMethods } from "../lib/password-auth.ts";
import { currentSessionCheck } from "../lib/session.ts";
import type { SessionRecord } from "../lib/session.ts";
import "./SignInMethodsCard.css";

const loadPasskeyEnrollment = routeModule(
  () => import("../lib/passkey-enrollment.ts"),
);
const SignInPasswordForm = lazy(
  routeModule(() => import("./SignInPasswordForm.tsx")),
);

function passkeyCreationSupported(scope: typeof globalThis = globalThis): boolean {
  const candidate = scope as typeof globalThis & {
    readonly isSecureContext?: boolean;
    readonly PublicKeyCredential?: unknown;
    readonly navigator?: Navigator;
  };
  return candidate.isSecureContext !== false &&
    typeof candidate.PublicKeyCredential !== "undefined" &&
    typeof candidate.navigator?.credentials?.create === "function";
}

function isPasskeyProviderAdvertised(
  response: TakosumiAccountsAuthProvidersResponse | undefined,
): boolean {
  return Array.isArray(response?.providers) && response.providers.some((provider) =>
    provider?.id === "passkey" && provider.enabled === true &&
    typeof provider.protocol === "string" &&
    provider.protocol.trim().toLowerCase() === "webauthn"
  );
}

async function readPasskeyEnrollmentAvailability(
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const response = await apiFetch<TakosumiAccountsAuthProvidersResponse>(
      AUTH_PROVIDERS,
      { auth: false, signal, redirect: "error" },
    );
    return isPasskeyProviderAdvertised(response);
  } catch (error) {
    // Older account hosts may omit this optional discovery route entirely.
    if (error instanceof ApiError && error.status === 404) return false;
    throw error;
  }
}

/** Read-only GET failures must not render form-mutation copy ("Check your details"). */
function methodsReadErrorKey(error: unknown): MessageKey {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return "account.passkey.session";
    if (error.status === 429) return "password.error.rateLimited";
    if (error.status === 404 || error.status === 503) return "password.error.unavailable";
  }
  return "common.fetchFailedGeneric";
}

export default function SignInMethodsCard(props: {
  readonly session: SessionRecord;
  readonly issuerOwned: boolean;
}) {
  const controller = new AbortController();
  onCleanup(() => controller.abort());
  const [methods, { refetch }] = createResource(async () => {
    const sessionIsCurrent = currentSessionCheck();
    const result = await readSignInMethods(controller.signal);
    if (controller.signal.aborted || !sessionIsCurrent()) {
      throw new Error("Session changed while loading sign-in methods");
    }
    return result;
  });
  const [passkeyAvailable, { refetch: refetchPasskey }] = createResource(
    () => (props.issuerOwned && passkeyCreationSupported() ? true : undefined),
    async () => {
      const sessionIsCurrent = currentSessionCheck();
      const result = await readPasskeyEnrollmentAvailability(controller.signal);
      if (controller.signal.aborted || !sessionIsCurrent()) {
        throw new Error("Session changed while checking passkey availability");
      }
      return result;
    },
  );
  const available = () => settledOrUndefined(passkeyAvailable);
  const data = () => settledOrUndefined(methods);
  const [busy, setBusy] = createSignal(false);
  const [formOpen, setFormOpen] = createSignal(false);
  const [error, setError] = createSignal<MessageKey>();
  const [saved, setSaved] = createSignal(false);
  const [passkeyBusy, setPasskeyBusy] = createSignal(false);
  const [passkeyError, setPasskeyError] = createSignal<MessageKey>();
  const [passkeySaved, setPasskeySaved] = createSignal(false);
  let sectionHeadingRef: HTMLHeadingElement | undefined;
  let methodsRetryRef: HTMLButtonElement | undefined;
  let passkeyRetryRef: HTMLButtonElement | undefined;
  let toggleRef: HTMLButtonElement | undefined;
  let addPasskeyRef: HTMLButtonElement | undefined;
  const signInHref = "/sign-in?return=%2Faccount";

  const restoreToggleFocus = () => {
    requestAnimationFrame(() => {
      if (controller.signal.aborted) return;
      const target =
        (toggleRef?.isConnected ? toggleRef : undefined) ??
        (methodsRetryRef?.isConnected ? methodsRetryRef : undefined) ??
        (sectionHeadingRef?.isConnected ? sectionHeadingRef : undefined) ??
        document.getElementById("main");
      target?.focus({ preventScroll: true });
    });
  };
  const restorePasskeyFocus = () => {
    requestAnimationFrame(() => {
      if (controller.signal.aborted) return;
      const target =
        (addPasskeyRef?.isConnected ? addPasskeyRef : undefined) ??
        (passkeyRetryRef?.isConnected ? passkeyRetryRef : undefined) ??
        (sectionHeadingRef?.isConnected ? sectionHeadingRef : undefined) ??
        document.getElementById("main");
      target?.focus({ preventScroll: true });
    });
  };

  const retryMethods = (button: HTMLButtonElement) => {
    if (methods.loading || controller.signal.aborted) return;
    const hadFocus = typeof document !== "undefined" && document.activeElement === button;
    void Promise.resolve(refetch()).finally(() => {
      if (!hadFocus || controller.signal.aborted || typeof document === "undefined") return;
      queueMicrotask(() => {
        if (controller.signal.aborted || button.isConnected) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const target =
          (toggleRef?.isConnected ? toggleRef : undefined) ??
          (sectionHeadingRef?.isConnected ? sectionHeadingRef : undefined) ??
          document.getElementById("main");
        target?.focus({ preventScroll: true });
      });
    });
  };

  const retryPasskey = (button: HTMLButtonElement) => {
    if (passkeyAvailable.loading || controller.signal.aborted) return;
    const hadFocus = typeof document !== "undefined" && document.activeElement === button;
    void Promise.resolve(refetchPasskey()).finally(() => {
      if (!hadFocus || controller.signal.aborted || typeof document === "undefined") return;
      queueMicrotask(() => {
        if (controller.signal.aborted || button.isConnected) return;
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement) return;
        const target =
          (addPasskeyRef?.isConnected ? addPasskeyRef : undefined) ??
          (sectionHeadingRef?.isConnected ? sectionHeadingRef : undefined) ??
          document.getElementById("main");
        target?.focus({ preventScroll: true });
      });
    });
  };

  const bannerError = (showUsername: boolean): MessageKey | undefined => {
    const key = error();
    if (!key) return undefined;
    if (
      formOpen() &&
      (key === "password.error.length" ||
        key === "password.error.confirm" ||
        (showUsername &&
          (key === "password.error.usernameUnavailable" || key === "password.usernameHint")))
    ) {
      return undefined;
    }
    return key;
  };

  const preloadPasswordForm = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void SignInPasswordForm.preload().catch(() => {});
  };

  const preloadPasskeyEnrollment = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void loadPasskeyEnrollment().catch(() => {});
  };

  async function addPasskey() {
    if (passkeyBusy() || busy() || !props.issuerOwned || available() !== true) return;
    setPasskeyError(undefined);
    setPasskeySaved(false);
    setPasskeyBusy(true);
    let passkeyMod: typeof import("../lib/passkey-enrollment.ts") | undefined;
    try {
      passkeyMod = await loadPasskeyEnrollment();
      if (controller.signal.aborted) return;
      const result = await passkeyMod.enrollPasskey(
        { subject: props.session.subject },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (result.subject !== props.session.subject) throw new Error("Passkey enrollment could not be confirmed");
      setPasskeySaved(true);
    } catch (error) {
      if (!controller.signal.aborted) {
        setPasskeyError(
          passkeyMod ? passkeyMod.passkeyEnrollmentErrorKey(error) : "account.passkey.failed",
        );
      }
    } finally {
      if (!controller.signal.aborted) setPasskeyBusy(false);
    }
  }

  // A disabled provider with no saved identity has no setting to show.
  // Keep existing credentials, recovery guidance and read failures visible.
  const passwordInfo = () => {
    const method = data();
    return method?.passwordEnabled || method?.username || method?.hasPassword ? method : undefined;
  };
  return <Show when={methods.loading || methods.error || passwordInfo() || passkeyAvailable.loading || passkeyAvailable.error || available() === true}>
    <section class="tg-settings-section" aria-labelledby="account-sign-in-methods-heading">
      <h2
        ref={sectionHeadingRef}
        tabindex="-1"
        id="account-sign-in-methods-heading"
        class="tg-settings-heading"
      >
        {t("password.methods.title")}
      </h2>
      <p class="tg-settings-note">{t("password.methods.body")}</p>
      <div class="acct-sign-in-methods">
        <Show when={methods.error}>
          <Toast tone="error">{t(methodsReadErrorKey(methods.error))}</Toast>
          <Button
            ref={methodsRetryRef}
            type="button"
            busy={methods.loading}
            aria-label={`${t("common.retry")}: ${t("password.methods.title")}`}
            onClick={(event) => retryMethods(event.currentTarget)}
          >
            {t("common.retry")}
          </Button>
        </Show>
        <Show when={methods.loading && !data()}><p role="status">{t("common.loading")}</p></Show>
        <Show when={passwordInfo()}>
          {(method) => (
            <div class="acct-sign-in-password">
              <Show when={method().username}>
                {(username) => (
                  <dl class="tg-settings-group acct-identity" style={{ width: "100%" }}>
                    <div class="tg-settings-row">
                      <dt class="tg-settings-label">{t("password.username")}</dt>
                      <dd class="tg-settings-value">{username()}</dd>
                    </div>
                  </dl>
                )}
              </Show>
              <Show when={method().passwordEnabled} fallback={<p class="muted">{t("password.methods.unavailable")}</p>}>
                <Show when={method().canSetPassword} fallback={<p class="muted">
                  {t(method().eligible ? "password.methods.freshSession" : "password.methods.linkRequired")} <Show when={method().eligible}><a href={signInHref}>{t("password.methods.reauthenticate")}</a></Show>
                </p>}>
                  <Show
                    when={formOpen()}
                    fallback={
                      <Button
                        ref={toggleRef}
                        type="button"
                        variant="secondary"
                        size="sm"
                        aria-expanded={false}
                        disabled={busy() || passkeyBusy()}
                        onPointerEnter={preloadPasswordForm}
                        onFocus={preloadPasswordForm}
                        onTouchStart={preloadPasswordForm}
                        onClick={() => {
                          setError(undefined);
                          setSaved(false);
                          setFormOpen(true);
                        }}
                      >
                        {t(method().hasPassword ? "password.methods.change" : "password.methods.set")}
                      </Button>
                    }
                  >
                    <ErrorBoundary
                      fallback={(err, reset) => (
                        <PasswordFormLoadError
                          error={err}
                          retry={reset}
                          onClose={() => {
                            setFormOpen(false);
                            setError(undefined);
                            restoreToggleFocus();
                          }}
                        />
                      )}
                    >
                      <Suspense fallback={<p role="status">{t("common.loading")}</p>}>
                        <SignInPasswordForm
                          hasPassword={method().hasPassword}
                          hasUsername={Boolean(method().username)}
                          signInHref={signInHref}
                          signal={controller.signal}
                          busy={busy()}
                          passkeyBusy={passkeyBusy()}
                          error={error()}
                          onBusyChange={setBusy}
                          onErrorChange={setError}
                          onSavedChange={setSaved}
                          onClose={() => setFormOpen(false)}
                          onRefetchMethods={async () => {
                            await refetch();
                            return Boolean(methods.error);
                          }}
                          onRestoreFocus={restoreToggleFocus}
                        />
                      </Suspense>
                    </ErrorBoundary>
                  </Show>
                </Show>
              </Show>
              <Show when={saved()}>
                <Toast
                  tone="success"
                  onDismiss={() => {
                    setSaved(false);
                    restoreToggleFocus();
                  }}
                >
                  {t("password.methods.saved")}
                </Toast>
              </Show>
              <Show when={bannerError(!method().hasPassword && !method().username)}>
                {(key) => <Toast tone="error">{t(key())}</Toast>}
              </Show>
            </div>
          )}
        </Show>
        <Show when={passkeyAvailable.loading && !available() && !(methods.loading && !data())}>
          <p role="status">{t("common.loading")}</p>
        </Show>
        <Show when={passkeyAvailable.error}>
          <Toast tone="error">{t("account.passkey.checkFailed")}</Toast>
          <Button
            ref={passkeyRetryRef}
            type="button"
            busy={passkeyAvailable.loading}
            aria-label={`${t("common.retry")}: ${t("account.passkey.title")}`}
            onClick={(event) => retryPasskey(event.currentTarget)}
          >
            {t("common.retry")}
          </Button>
        </Show>
        <Show when={available() === true}>
          <div class="password-form">
            <h3>{t("account.passkey.title")}</h3>
            <p class="muted">{t("account.passkey.body")}</p>
            <Button
              ref={addPasskeyRef}
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy()}
              busy={passkeyBusy()}
              onPointerEnter={preloadPasskeyEnrollment}
              onFocus={preloadPasskeyEnrollment}
              onTouchStart={preloadPasskeyEnrollment}
              onClick={() => void addPasskey()}
            >
              {t("account.passkey.add")}
            </Button>
            <Show when={passkeySaved()}>
              <Toast
                tone="success"
                onDismiss={() => {
                  setPasskeySaved(false);
                  restorePasskeyFocus();
                }}
              >
                {t("account.passkey.saved")}
              </Toast>
            </Show>
            <Show when={passkeyError()}>
              {(key) => <Toast tone="error">{t(key())}</Toast>}
            </Show>
          </div>
        </Show>
      </div>
    </section>
  </Show>;
}

function PasswordFormLoadError(props: {
  readonly error: unknown;
  readonly retry: () => void;
  readonly onClose: () => void;
}) {
  const unrequested = props.error instanceof OfflineRouteError;
  const staleAsset =
    !unrequested &&
    (Boolean(failedRouteModule(props.error)) || isLikelyStaleAssetError(props.error));
  const offline = createOfflineState();
  if (staleAsset) {
    if (!offline()) reloadForStaleAsset(props.error);
    onCleanup(() => cancelDashboardRecovery(props.error));
  }
  return (
    <div class="acct-sign-in-methods-actions" data-testid="password-form-load-error">
      <Toast tone="error">
        {unrequested
          ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
          : staleAsset
            ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted")
            : t("common.fetchFailedGeneric")}
      </Toast>
      <Show
        when={staleAsset}
        fallback={
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={offline()}
            onClick={() => {
              if (!offline()) props.retry();
            }}
          >
            {t("common.retry")}
          </Button>
        }
      >
        <Button
          type="button"
          size="sm"
          variant="secondary"
          busy={checkingDashboardAsset(props.error)}
          disabled={offline()}
          onClick={() => {
            if (!offline()) reloadDashboard(props.error);
          }}
        >
          {t("errorBoundary.reload")}
        </Button>
      </Show>
      <Button type="button" size="sm" variant="ghost" onClick={() => props.onClose()}>
        {t("common.cancel")}
      </Button>
    </div>
  );
}
