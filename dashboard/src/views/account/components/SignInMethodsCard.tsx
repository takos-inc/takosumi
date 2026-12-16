import { createResource, createSignal, onCleanup, Show } from "solid-js";
import { Button, FormField, Input, Toast } from "../../../components/ui/index.ts";
import KVList from "../../../components/ui/KVList.tsx";
import { type MessageKey, t } from "../../../i18n/index.ts";
import { settledOrUndefined } from "../../../lib/resource-read.ts";
import { passwordErrorKey, readSignInMethods, setAccountPassword, validNewPassword } from "../lib/password-auth.ts";
import { currentSessionCheck, refreshSession } from "../lib/session.ts";
import type { SessionRecord } from "../lib/session.ts";
import {
  enrollPasskey,
  passkeyCreationSupported,
  passkeyEnrollmentErrorKey,
  readPasskeyEnrollmentAvailability,
} from "../lib/passkey-enrollment.ts";
import "../../../styles/password-auth.css";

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
  let toggleRef: HTMLButtonElement | undefined;
  let formRef: HTMLFormElement | undefined;
  let usernameRef: HTMLInputElement | undefined;
  let currentPasswordRef: HTMLInputElement | undefined;
  let newPasswordRef: HTMLInputElement | undefined;
  let confirmPasswordRef: HTMLInputElement | undefined;
  let addPasskeyRef: HTMLButtonElement | undefined;
  const signInHref = "/sign-in?return=%2Faccount";

  const focusFirstInput = () => {
    const focus = () => {
      if (controller.signal.aborted || !formOpen() || formRef?.contains(document.activeElement)) return;
      const first =
        (usernameRef?.isConnected ? usernameRef : undefined) ??
        (currentPasswordRef?.isConnected ? currentPasswordRef : undefined) ??
        (newPasswordRef?.isConnected ? newPasswordRef : undefined);
      first?.focus();
    };
    queueMicrotask(() => {
      if (controller.signal.aborted || !formOpen() || formRef?.contains(document.activeElement)) return;
      if (
        usernameRef?.isConnected ||
        currentPasswordRef?.isConnected ||
        newPasswordRef?.isConnected
      ) {
        focus();
        return;
      }
      requestAnimationFrame(focus);
    });
  };
  const restoreToggleFocus = () => {
    requestAnimationFrame(() => {
      if (toggleRef?.isConnected) toggleRef.focus();
    });
  };
  const restorePasskeyFocus = () => {
    requestAnimationFrame(() => {
      if (addPasskeyRef?.isConnected) addPasskeyRef.focus();
    });
  };

  const usernameFieldError = (showUsername: boolean) =>
    showUsername && error() === "password.error.usernameUnavailable"
      ? t("password.error.usernameUnavailable")
      : undefined;
  const passwordFieldError = () =>
    error() === "password.error.length" ? t("password.error.length") : undefined;
  const confirmFieldError = () =>
    error() === "password.error.confirm" ? t("password.error.confirm") : undefined;
  const bannerError = (showUsername: boolean): MessageKey | undefined => {
    const key = error();
    if (!key) return undefined;
    if (
      formOpen() &&
      (key === "password.error.length" ||
        key === "password.error.confirm" ||
        (showUsername && key === "password.error.usernameUnavailable"))
    ) {
      return undefined;
    }
    return key;
  };

  async function addPasskey() {
    if (passkeyBusy() || busy() || !props.issuerOwned || available() !== true) return;
    setPasskeyError(undefined);
    setPasskeySaved(false);
    setPasskeyBusy(true);
    try {
      const result = await enrollPasskey({ subject: props.session.subject }, controller.signal);
      if (controller.signal.aborted) return;
      if (result.subject !== props.session.subject) throw new Error("Passkey enrollment could not be confirmed");
      setPasskeySaved(true);
    } catch (error) {
      if (!controller.signal.aborted) setPasskeyError(passkeyEnrollmentErrorKey(error));
    } finally {
      if (!controller.signal.aborted) setPasskeyBusy(false);
    }
  }

  async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    if (busy() || passkeyBusy()) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const username = String(fields.get("username") ?? "").trim();
    const password = String(fields.get("password") ?? "");
    const currentPassword = String(fields.get("currentPassword") ?? "");
    setError(undefined);
    setSaved(false);
    if (!validNewPassword(password)) {
      setError("password.error.length");
      newPasswordRef?.focus();
      return;
    }
    if (password !== fields.get("confirmPassword")) {
      setError("password.error.confirm");
      confirmPasswordRef?.focus();
      return;
    }
    setBusy(true);
    let passwordSaved = false;
    let sessionConfirmed = false;
    try {
      const result = await setAccountPassword(
        { password, ...(username ? { username } : {}), ...(currentPassword ? { currentPassword } : {}) },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      passwordSaved = true;
      form.reset();
      const session = await refreshSession();
      if (controller.signal.aborted) return;
      if (!session || session.subject !== result.subject) {
        setFormOpen(false);
        setSaved(false);
        setError("account.passkey.session");
        return;
      }
      sessionConfirmed = true;
      await refetch();
      if (controller.signal.aborted) return;
      setFormOpen(false);
      if (methods.error) {
        setSaved(false);
        return;
      }
      setError(undefined);
      setSaved(true);
    } catch (err) {
      if (controller.signal.aborted) return;
      if (passwordSaved) setFormOpen(false);
      setSaved(false);
      const key = passwordSaved
        ? (sessionConfirmed ? "password.error.failed" : "account.passkey.session")
        : passwordErrorKey(err);
      setError(key);
      if (!passwordSaved && key === "password.error.usernameUnavailable") {
        requestAnimationFrame(() => {
          if (usernameRef?.isConnected) usernameRef.focus();
        });
      }
    } finally {
      if (!controller.signal.aborted) {
        setBusy(false);
        if (passwordSaved) restoreToggleFocus();
      }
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
      <h2 id="account-sign-in-methods-heading" class="tg-settings-heading">{t("password.methods.title")}</h2>
      <p class="tg-settings-note">{t("password.methods.body")}</p>
      <div class="acct-sign-in-methods">
        <Show when={methods.error}>
          <Toast tone="error">{t(passwordErrorKey(methods.error))}</Toast>
          <Button type="button" busy={methods.loading} onClick={() => void refetch()}>{t("common.retry")}</Button>
        </Show>
        <Show when={methods.loading && !data()}><p role="status">{t("common.loading")}</p></Show>
        <Show when={passwordInfo()}>
          {(method) => (
            <div class="acct-sign-in-password">
              <Show when={method().username}>
                {(username) => <KVList items={[{ label: t("password.username"), value: username() }]} />}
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
                        onClick={() => {
                          setError(undefined);
                          setSaved(false);
                          setFormOpen(true);
                          focusFirstInput();
                        }}
                      >
                        {t(method().hasPassword ? "password.methods.change" : "password.methods.set")}
                      </Button>
                    }
                  >
                    <form ref={formRef} class="password-form" onSubmit={(event) => void submit(event)} aria-label={t(method().hasPassword ? "password.methods.change" : "password.methods.set")}>
                      <Show when={!method().hasPassword && !method().username}>
                        <FormField
                          label={t("password.username")}
                          error={usernameFieldError(true)}
                          required
                        >
                          <Input
                            ref={usernameRef}
                            aria-label={t("password.username")}
                            name="username"
                            autocomplete="username"
                            autocapitalize="none"
                            spellcheck={false}
                            pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{2,31}"
                            title={t("password.usernameHint")}
                            required
                            invalid={Boolean(usernameFieldError(true))}
                            disabled={busy()}
                            onInput={() => {
                              if (error() === "password.error.usernameUnavailable") setError(undefined);
                            }}
                          />
                        </FormField>
                      </Show>
                      <Show when={method().hasPassword}>
                        <FormField label={t("password.currentPassword")}>
                          <Input
                            ref={currentPasswordRef}
                            aria-label={t("password.currentPassword")}
                            name="currentPassword"
                            type="password"
                            autocomplete="current-password"
                            disabled={busy()}
                            onInput={() => {
                              if (error() === "password.error.credentials") setError(undefined);
                            }}
                          />
                        </FormField>
                        <p class="muted">{t("password.methods.proofHint")} <a href={signInHref}>{t("password.methods.reauthenticate")}</a></p>
                      </Show>
                      <FormField
                        label={t("password.newPassword")}
                        hint={t("password.passwordHint")}
                        error={passwordFieldError()}
                        required
                      >
                        <Input
                          ref={newPasswordRef}
                          aria-label={t("password.newPassword")}
                          name="password"
                          type="password"
                          autocomplete="new-password"
                          required
                          invalid={Boolean(passwordFieldError())}
                          disabled={busy()}
                          onInput={() => {
                            if (error() === "password.error.length" || error() === "password.error.confirm") {
                              setError(undefined);
                            }
                          }}
                        />
                      </FormField>
                      <FormField
                        label={t("password.confirmPassword")}
                        error={confirmFieldError()}
                        required
                      >
                        <Input
                          ref={confirmPasswordRef}
                          aria-label={t("password.confirmPassword")}
                          name="confirmPassword"
                          type="password"
                          autocomplete="new-password"
                          required
                          invalid={Boolean(confirmFieldError())}
                          disabled={busy()}
                          onInput={() => {
                            if (error() === "password.error.confirm") setError(undefined);
                          }}
                        />
                      </FormField>
                      <div class="acct-sign-in-methods-actions">
                        <Button type="submit" variant="primary" disabled={passkeyBusy()} busy={busy()}>
                          {t(method().hasPassword ? "password.methods.change" : "password.methods.set")}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          disabled={busy()}
                          onClick={() => {
                            setFormOpen(false);
                            setError(undefined);
                            restoreToggleFocus();
                          }}
                        >
                          {t("common.cancel")}
                        </Button>
                      </div>
                    </form>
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
          <Button type="button" busy={passkeyAvailable.loading} onClick={() => void refetchPasskey()}>{t("common.retry")}</Button>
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
