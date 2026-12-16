import { createUniqueId, onMount, Show } from "solid-js";
import { Button, FormField, Input } from "../../../components/ui/index.ts";
import { type MessageKey, t } from "../../../i18n/index.ts";
import { isImeComposing } from "../../../lib/ime.ts";
import {
  passwordErrorKey,
  setAccountPassword,
  validNewPassword,
} from "../lib/password-auth.ts";
import { refreshSession } from "../lib/session.ts";

const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/u;

export interface SignInPasswordFormProps {
  readonly hasPassword: boolean;
  readonly hasUsername: boolean;
  readonly signInHref: string;
  readonly signal: AbortSignal;
  readonly busy: boolean;
  readonly passkeyBusy: boolean;
  readonly error: MessageKey | undefined;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onErrorChange: (error: MessageKey | undefined) => void;
  readonly onSavedChange: (saved: boolean) => void;
  readonly onClose: () => void;
  readonly onRefetchMethods: () => Promise<boolean>;
  readonly onRestoreFocus: () => void;
}

export default function SignInPasswordForm(props: SignInPasswordFormProps) {
  const proofHintId = createUniqueId();
  let formRef: HTMLFormElement | undefined;
  let usernameRef: HTMLInputElement | undefined;
  let currentPasswordRef: HTMLInputElement | undefined;
  let newPasswordRef: HTMLInputElement | undefined;
  let confirmPasswordRef: HTMLInputElement | undefined;

  const focusFirstInput = () => {
    const canFocus = () => {
      if (props.signal.aborted || formRef?.contains(document.activeElement)) {
        return false;
      }
      const active = document.activeElement;
      return !active || active === document.body || active === document.documentElement;
    };
    const focus = () => {
      if (!canFocus()) return;
      const first =
        (usernameRef?.isConnected ? usernameRef : undefined) ??
        (currentPasswordRef?.isConnected ? currentPasswordRef : undefined) ??
        (newPasswordRef?.isConnected ? newPasswordRef : undefined);
      first?.focus();
    };
    queueMicrotask(() => {
      if (!canFocus()) return;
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

  onMount(focusFirstInput);

  const showUsername = () => !props.hasPassword && !props.hasUsername;
  const usernameFieldError = () => {
    if (!showUsername()) return undefined;
    const key = props.error;
    if (key === "password.error.usernameUnavailable" || key === "password.usernameHint") {
      return t(key);
    }
    return undefined;
  };
  const passwordFieldError = () =>
    props.error === "password.error.length" ? t("password.error.length") : undefined;
  const confirmFieldError = () =>
    props.error === "password.error.confirm" ? t("password.error.confirm") : undefined;

  async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
    event.preventDefault();
    if (props.busy || props.passkeyBusy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const username = String(fields.get("username") ?? "").trim();
    const password = String(fields.get("password") ?? "");
    const currentPassword = String(fields.get("currentPassword") ?? "");
    props.onErrorChange(undefined);
    props.onSavedChange(false);
    if (usernameRef?.isConnected && !USERNAME_PATTERN.test(username)) {
      props.onErrorChange("password.usernameHint");
      usernameRef.focus();
      return;
    }
    if (!validNewPassword(password)) {
      props.onErrorChange("password.error.length");
      newPasswordRef?.focus();
      return;
    }
    if (password !== fields.get("confirmPassword")) {
      props.onErrorChange("password.error.confirm");
      confirmPasswordRef?.focus();
      return;
    }
    props.onBusyChange(true);
    let passwordSaved = false;
    let sessionConfirmed = false;
    try {
      const result = await setAccountPassword(
        {
          password,
          ...(username ? { username } : {}),
          ...(currentPassword ? { currentPassword } : {}),
        },
        props.signal,
      );
      if (props.signal.aborted) return;
      passwordSaved = true;
      form.reset();
      const session = await refreshSession();
      if (props.signal.aborted) return;
      if (!session || session.subject !== result.subject) {
        props.onClose();
        props.onSavedChange(false);
        props.onErrorChange("account.passkey.session");
        return;
      }
      sessionConfirmed = true;
      const refetchFailed = await props.onRefetchMethods();
      if (props.signal.aborted) return;
      props.onClose();
      if (refetchFailed) {
        props.onSavedChange(false);
        return;
      }
      props.onErrorChange(undefined);
      props.onSavedChange(true);
    } catch (err) {
      if (props.signal.aborted) return;
      if (passwordSaved) props.onClose();
      props.onSavedChange(false);
      const key = passwordSaved
        ? sessionConfirmed
          ? "password.error.failed"
          : "account.passkey.session"
        : passwordErrorKey(err);
      props.onErrorChange(key);
      if (!passwordSaved && key === "password.error.usernameUnavailable") {
        requestAnimationFrame(() => {
          if (usernameRef?.isConnected) usernameRef.focus();
        });
      }
    } finally {
      if (!props.signal.aborted) {
        props.onBusyChange(false);
        if (passwordSaved) props.onRestoreFocus();
      }
    }
  }

  return (
    <form
      ref={formRef}
      class="password-form"
      noValidate
      onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && isImeComposing(event)) {
          event.preventDefault();
          return;
        }
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !isImeComposing(event) &&
          !props.busy
        ) {
          event.preventDefault();
          props.onClose();
          props.onErrorChange(undefined);
          props.onRestoreFocus();
        }
      }}
      aria-label={t(props.hasPassword ? "password.methods.change" : "password.methods.set")}
    >
      <Show when={showUsername()}>
        <FormField
          label={t("password.username")}
          error={usernameFieldError()}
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
            invalid={Boolean(usernameFieldError())}
            readOnly={props.busy}
            onInput={() => {
              if (
                props.error === "password.error.usernameUnavailable" ||
                props.error === "password.usernameHint"
              ) {
                props.onErrorChange(undefined);
              }
            }}
          />
        </FormField>
      </Show>
      <Show when={props.hasPassword}>
        <FormField label={t("password.currentPassword")}>
          <Input
            ref={currentPasswordRef}
            aria-label={t("password.currentPassword")}
            aria-describedby={proofHintId}
            name="currentPassword"
            type="password"
            autocomplete="current-password"
            readOnly={props.busy}
            onInput={() => {
              if (props.error === "password.error.credentials") {
                props.onErrorChange(undefined);
              }
            }}
          />
        </FormField>
        <p class="tg-field-hint" id={proofHintId}>
          {t("password.methods.proofHint")}{" "}
          <a href={props.signInHref}>{t("password.methods.reauthenticate")}</a>
        </p>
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
          readOnly={props.busy}
          onInput={() => {
            if (
              props.error === "password.error.length" ||
              props.error === "password.error.confirm"
            ) {
              props.onErrorChange(undefined);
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
          readOnly={props.busy}
          onInput={() => {
            if (props.error === "password.error.confirm") {
              props.onErrorChange(undefined);
            }
          }}
        />
      </FormField>
      <div class="acct-sign-in-methods-actions">
        <Button type="submit" variant="primary" disabled={props.passkeyBusy} busy={props.busy}>
          {t(props.hasPassword ? "password.methods.change" : "password.methods.set")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={props.busy}
          onClick={() => {
            props.onClose();
            props.onErrorChange(undefined);
            props.onRestoreFocus();
          }}
        >
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}
