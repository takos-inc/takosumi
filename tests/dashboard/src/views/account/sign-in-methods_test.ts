import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";

const read = (relativePath: string) =>
  readFileSync(
    resolve(import.meta.dir, "../../../../../dashboard/src", relativePath),
    "utf8",
  );

const cardSource = read("views/account/components/SignInMethodsCard.tsx");
const formSource = read("views/account/components/SignInPasswordForm.tsx");
const profileSource = read("views/account/sections/ProfileSection.tsx");
const passwordAuthCss = read("styles/password-auth.css");
const tokensCss = read("styles/tokens.css");

describe("SignInMethodsCard UX, feedback placement, and focus management", () => {
  test("renders password saved status and API errors directly inside the password block before the passkey section", () => {
    const passwordBlockStart = cardSource.indexOf('<div class="acct-sign-in-password">');
    const passkeySectionStart = cardSource.indexOf('t("account.passkey.title")');
    expect(passwordBlockStart).toBeGreaterThan(-1);
    expect(passkeySectionStart).toBeGreaterThan(passwordBlockStart);

    const passwordBlock = cardSource.slice(passwordBlockStart, passkeySectionStart);
    const afterPasskey = cardSource.slice(passkeySectionStart);

    expect(passwordBlock).toContain("<Show when={saved()}>");
    expect(passwordBlock).toContain('{t("password.methods.saved")}');
    expect(passwordBlock).toContain("<Show when={bannerError(!method().hasPassword && !method().username)}>");
    // Never detached below "Add a passkey".
    expect(afterPasskey).not.toContain("<Show when={saved()}>");
    expect(afterPasskey).not.toContain('t("password.methods.saved")');
    expect(afterPasskey).not.toContain("bannerError(");
    expect(afterPasskey).not.toContain("<Show when={error()}>");
  });

  test("wires inline validation errors onto FormField controls without duplicating form banners", () => {
    expect(formSource).toContain("error={usernameFieldError()}");
    expect(formSource).toContain("invalid={Boolean(usernameFieldError())}");
    expect(formSource).toContain("error={passwordFieldError()}");
    expect(formSource).toContain("invalid={Boolean(passwordFieldError())}");
    expect(formSource).toContain("error={confirmFieldError()}");
    expect(formSource).toContain("invalid={Boolean(confirmFieldError())}");

    // Client-side validation focuses the offending input.
    expect(formSource).toMatch(
      /if \(!validNewPassword\(password\)\) \{\s*props\.onErrorChange\("password\.error\.length"\);\s*newPasswordRef\?\.focus\(\);\s*return;\s*\}/u,
    );
    expect(formSource).toMatch(
      /if \(password !== fields\.get\("confirmPassword"\)\) \{\s*props\.onErrorChange\("password\.error\.confirm"\);\s*confirmPasswordRef\?\.focus\(\);\s*return;\s*\}/u,
    );

    // Inline errors are suppressed from the form-level banner while the form is open.
    const bannerHelper = cardSource.slice(
      cardSource.indexOf("const bannerError ="),
      cardSource.indexOf("async function addPasskey"),
    );
    expect(bannerHelper).toContain('key === "password.error.length"');
    expect(bannerHelper).toContain('key === "password.error.confirm"');
    expect(bannerHelper).toContain('key === "password.error.usernameUnavailable"');
  });

  test("prevents saved and error states from coexisting when refreshSession fails after password update", () => {
    const submitSource = formSource.slice(
      formSource.indexOf("async function submit("),
      formSource.indexOf("return (\n    <form"),
    );
    expect(submitSource).toContain("props.onErrorChange(undefined);\n    props.onSavedChange(false);");
    // Never marks saved before refreshSession() confirms the updated session.
    expect(submitSource.indexOf("const session = await refreshSession();")).toBeLessThan(
      submitSource.indexOf("props.onSavedChange(true);"),
    );
    expect(submitSource).toMatch(
      /if \(!session \|\| session\.subject !== result\.subject\) \{\s*props\.onClose\(\);\s*props\.onSavedChange\(false\);\s*props\.onErrorChange\("account\.passkey\.session"\);\s*return;\s*\}/u,
    );
    // Catch path also clears saved before reporting an error.
    const catchBlock = submitSource.slice(submitSource.indexOf("} catch (err) {"));
    expect(catchBlock).toContain("props.onSavedChange(false);");
    expect(catchBlock).toContain('"account.passkey.session"');
    expect(en["account.passkey.session"].length).toBeGreaterThan(0);
    expect(ja["account.passkey.session"].length).toBeGreaterThan(0);
  });

  test("restores keyboard focus on open, cancel, save completion, and uses Toast for status announcements", () => {
    expect(cardSource).toContain("ref={toggleRef}");
    expect(formSource).toContain("ref={formRef}");
    expect(formSource).toContain("ref={usernameRef}");
    expect(formSource).toContain("ref={currentPasswordRef}");
    expect(formSource).toContain("ref={newPasswordRef}");
    expect(formSource).toContain("ref={confirmPasswordRef}");
    // Opening the lazy form focuses the first mounted input without stealing focus
    // if keyboard/autofill/script interaction already moved inside the form.
    expect(formSource).toContain("onMount(focusFirstInput);");
    expect(formSource).toContain("queueMicrotask(");
    expect(formSource).toContain(
      "if (props.signal.aborted || formRef?.contains(document.activeElement)) {",
    );
    expect(formSource).toContain("usernameRef?.isConnected ? usernameRef : undefined");
    expect(formSource).toContain("currentPasswordRef?.isConnected ? currentPasswordRef : undefined");
    expect(formSource).toContain("newPasswordRef?.isConnected ? newPasswordRef : undefined");
    // Cancel and save completion restore focus to toggleRef (or fallback on refetch error).
    expect(formSource).toMatch(
      /props\.onClose\(\);\s*props\.onErrorChange\(undefined\);\s*props\.onRestoreFocus\(\);/u,
    );
    expect(formSource).toContain("if (passwordSaved) props.onRestoreFocus();");
    // Uses Toast for reliable live-region announcements.
    expect(cardSource).toContain("<Toast");
    expect(cardSource).toContain('tone="success"');
    expect(cardSource).toContain('tone="error"');
  });

  test("keeps SignInMethodsCard below Sign-out in ProfileSection and uses only defined CSS tokens", () => {
    const signOutIndex = profileSource.indexOf('class="tg-settings-section acct-sign-out"');
    const deferredMethodsIndex = profileSource.indexOf("<SignInMethodsCard");
    expect(signOutIndex).toBeGreaterThan(-1);
    expect(deferredMethodsIndex).toBeGreaterThan(signOutIndex);

    // Every --tg-* token referenced in password-auth.css must exist in tokens.css.
    const usedTokens = [...passwordAuthCss.matchAll(/var\((--tg-[a-z0-9-]+)\)/gu)].map((m) => m[1]!);
    expect(usedTokens.length).toBeGreaterThan(0);
    for (const token of usedTokens) {
      expect(tokensCss).toContain(`${token}:`);
    }
    expect(cardSource).toMatch(/ref=\{addPasskeyRef\}[\s\S]{0,80}variant="secondary"\s+size="sm"/u);
  });

  test("Wave 9A: reads methods and passkey availability via settledOrUndefined with signal/session guards and busy retry buttons", () => {
    expect(cardSource).toContain("readSignInMethods(controller.signal)");
    expect(cardSource).toContain("currentSessionCheck()");
    expect(cardSource).toContain("const available = () => settledOrUndefined(passkeyAvailable);");
    expect(cardSource).toContain("const data = () => settledOrUndefined(methods);");
    expect(cardSource).not.toContain("passkeyAvailable()");
    expect(cardSource).not.toContain("methods()");
    expect(cardSource).toContain("busy={methods.loading}");
    expect(cardSource).toContain("busy={passkeyAvailable.loading}");
  });
});
