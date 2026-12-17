import { createSignal, createUniqueId, onCleanup, onMount, Show } from "solid-js";
import { useNavigate } from "@solidjs/router";
import { type MessageKey, t } from "../../i18n/index.ts";
import {
  cancelDashboardRecovery,
  isLikelyStaleAssetError,
  reloadForStaleAsset,
} from "../../lib/chunk-reload.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { safeOAuthReturnTo } from "../../lib/oauth-return-to.ts";
import { OfflineRouteError } from "../../lib/offline.ts";
import { failedRouteModule, routeModule } from "../../lib/route-module.ts";
import "../../styles/password-auth.css";

const PASSWORD_LOGIN_PATH = "/api/v1/auth/password/login";

const loadSessionModule = routeModule(
  () => import("../account/lib/session.ts"),
);

interface PasswordResult {
  readonly subject: string;
}

class PasswordLoginStatusError extends Error {
  constructor(readonly status: number) {
    super(`Password sign-in failed (${status}).`);
  }
}

async function authenticateWithPassword(
  username: string,
  password: string,
  signal?: AbortSignal,
): Promise<PasswordResult> {
  const res = await fetch(PASSWORD_LOGIN_PATH, {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ username: username.trim(), password }),
    signal,
  });
  if (!res.ok) throw new PasswordLoginStatusError(res.status);
  const ct = res.headers.get("content-type") ?? "";
  const data = ct.includes("application/json")
    ? ((await res.json().catch(() => undefined)) as unknown)
    : undefined;
  const subject =
    typeof data === "object" && data !== null
      ? (data as { readonly subject?: unknown }).subject
      : undefined;
  if (typeof subject !== "string" || !subject) {
    throw new Error("Invalid authentication response");
  }
  return { subject };
}

/** Never render server messages that could disclose an account or proof details. */
function passwordErrorKey(error: unknown): MessageKey {
  if (error instanceof PasswordLoginStatusError) {
    if (error.status === 429) return "password.error.rateLimited";
    if (error.status === 404 || error.status === 503) return "password.error.unavailable";
    if (error.status === 401 || error.status === 403) return "password.error.credentials";
  }
  return "password.error.failed";
}

export default function PasswordSignIn(props: {
  readonly returnTo?: string;
  readonly disabled?: boolean;
  readonly onPending: (pending: boolean) => void;
}) {
  const nav = useNavigate();
  const usernameId = createUniqueId();
  const passwordId = createUniqueId();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<MessageKey>();
  const [result, setResult] = createSignal<PasswordResult>();
  const controller = new AbortController();
  let usernameRef: HTMLInputElement | undefined;
  let staleError: unknown;
  let postNavigateResetTimer: ReturnType<typeof setTimeout> | undefined;
  const POST_NAVIGATE_RESET_MS = 2_000;
  const clearPostNavigateResetTimer = () => {
    if (postNavigateResetTimer !== undefined) {
      clearTimeout(postNavigateResetTimer);
      postNavigateResetTimer = undefined;
    }
  };
  const schedulePostNavigateReset = () => {
    clearPostNavigateResetTimer();
    postNavigateResetTimer = setTimeout(() => {
      postNavigateResetTimer = undefined;
      if (!controller.signal.aborted) {
        setBusy(false);
        props.onPending(false);
      }
    }, POST_NAVIGATE_RESET_MS);
  };
  const clearStaleRecovery = () => {
    if (staleError !== undefined) {
      cancelDashboardRecovery(staleError);
      staleError = undefined;
    }
  };
  const triggerStaleRecovery = (err: unknown) => {
    clearStaleRecovery();
    staleError = err;
    reloadForStaleAsset(err);
  };
  const restorePasswordSignIn = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    clearPostNavigateResetTimer();
    clearStaleRecovery();
    setBusy(false);
    setResult(undefined);
    props.onPending(false);
  };
  onMount(() => window.addEventListener("pageshow", restorePasswordSignIn));
  onCleanup(() => {
    clearPostNavigateResetTimer();
    clearStaleRecovery();
    controller.abort();
    window.removeEventListener("pageshow", restorePasswordSignIn);
  });

  async function finish(value: PasswordResult) {
    const { refreshSession } = await loadSessionModule();
    if (controller.signal.aborted) return false;
    const session = await refreshSession();
    if (controller.signal.aborted) return false;
    if (!session || session.subject !== value.subject) {
      setResult(undefined);
      setError("auth.passkeySessionFailed");
      return false;
    }
    const destination = safeOAuthReturnTo(props.returnTo);
    if (destination === "/oauth" || destination.startsWith("/oauth/")) {
      location.assign(destination);
      return true;
    }
    nav(destination, { replace: true });
    return false;
  }

  async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    if (busy() || props.disabled) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setBusy(true);
    props.onPending(true);
    setError(undefined);
    let navigating = false;
    try {
      // A session refresh failure never repeats the credential mutation.
      const value = result() ?? await authenticateWithPassword(String(fields.get("username") ?? ""), String(fields.get("password") ?? ""), controller.signal);
      if (controller.signal.aborted) return;
      form.reset();
      setResult(value);
      navigating = await finish(value);
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof OfflineRouteError) {
          setError("errorBoundary.routeOffline");
        } else if (
          Boolean(failedRouteModule(error)) ||
          isLikelyStaleAssetError(error)
        ) {
          triggerStaleRecovery(error);
          setError(
            typeof navigator !== "undefined" && navigator.onLine === false
              ? "errorBoundary.routeOffline"
              : "errorBoundary.body",
          );
        } else {
          setError(passwordErrorKey(error));
        }
      }
    } finally {
      if (!controller.signal.aborted) {
        if (navigating) {
          schedulePostNavigateReset();
        } else {
          setBusy(false);
          props.onPending(false);
        }
      }
    }
  }

  const submitAriaDisabled = () => (props.disabled || busy() ? "true" : undefined);

  return (
    <form
      class="password-form password-sign-in"
      onKeyDown={(event) => {
        if (event.key === "Enter" && isImeComposing(event)) {
          event.preventDefault();
        }
      }}
      onSubmit={(event) => void submit(event)}
      aria-label={t("password.login")}
    >
      <h2>{t("password.login")}</h2>
      <Show when={!result()}>
        <div class="tg-field">
          <label class="tg-field-label" for={usernameId}>
            {t("password.username")}
            <span class="tg-field-required" aria-hidden="true">*</span>
          </label>
          <input
            ref={usernameRef}
            id={usernameId}
            class="tg-input"
            aria-label={t("password.username")}
            aria-required="true"
            name="username"
            type="text"
            autocomplete="username"
            autocapitalize="none"
            spellcheck={false}
            required
            readOnly={busy()}
            disabled={props.disabled}
            aria-disabled={busy() || props.disabled ? "true" : undefined}
          />
        </div>
        <div class="tg-field">
          <label class="tg-field-label" for={passwordId}>
            {t("password.password")}
            <span class="tg-field-required" aria-hidden="true">*</span>
          </label>
          <input
            id={passwordId}
            class="tg-input"
            aria-label={t("password.password")}
            aria-required="true"
            name="password"
            type="password"
            autocomplete="current-password"
            required
            readOnly={busy()}
            disabled={props.disabled}
            aria-disabled={busy() || props.disabled ? "true" : undefined}
          />
        </div>
      </Show>
      <button
        type="submit"
        class="tg-btn tg-btn-primary"
        disabled={props.disabled}
        aria-disabled={submitAriaDisabled()}
        aria-busy={busy() ? "true" : undefined}
        onClick={(event) => {
          if (props.disabled || busy()) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        <Show when={busy()}>
          <span class="tg-btn-spinner" aria-hidden="true">
            <svg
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
              <path d="M21 12a9 9 0 1 1-6.219-8.56" />
            </svg>
          </span>
        </Show>
        {t(result() ? "password.continue" : "password.login")}
      </button>
      <Show when={result() && error()}>
        <button
          type="button"
          class="tg-btn tg-btn-secondary"
          disabled={busy() || props.disabled}
          aria-disabled={busy() || props.disabled ? "true" : undefined}
          onClick={(event) => {
            const hadFocus =
              typeof document !== "undefined" && document.activeElement === event.currentTarget;
            setResult(undefined);
            setError(undefined);
            if (!hadFocus) return;
            const focusUsername = () => {
              if (controller.signal.aborted || !usernameRef?.isConnected) return;
              const active = document.activeElement;
              if (active && active !== document.body && active !== document.documentElement) return;
              usernameRef.focus({ preventScroll: true });
            };
            queueMicrotask(() => {
              if (usernameRef?.isConnected) {
                focusUsername();
                return;
              }
              requestAnimationFrame(focusUsername);
            });
          }}
        >
          {t("auth.signIn")}
        </button>
      </Show>
      <Show when={error()}><p class="sign-in-error" role="alert">{t(error()!)}</p></Show>
    </form>
  );
}
