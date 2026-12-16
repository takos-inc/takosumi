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
    expect(cardSource).toContain("error={usernameFieldError(true)}");
    expect(cardSource).toContain("invalid={Boolean(usernameFieldError(true))}");
    expect(cardSource).toContain("error={passwordFieldError()}");
    expect(cardSource).toContain("invalid={Boolean(passwordFieldError())}");
    expect(cardSource).toContain("error={confirmFieldError()}");
    expect(cardSource).toContain("invalid={Boolean(confirmFieldError())}");

    // Client-side validation focuses the offending input.
    expect(cardSource).toMatch(
      /if \(!validNewPassword\(password\)\) \{\s*setError\("password\.error\.length"\);\s*newPasswordRef\?\.focus\(\);\s*return;\s*\}/u,
    );
    expect(cardSource).toMatch(
      /if \(password !== fields\.get\("confirmPassword"\)\) \{\s*setError\("password\.error\.confirm"\);\s*confirmPasswordRef\?\.focus\(\);\s*return;\s*\}/u,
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
    const submitSource = cardSource.slice(
      cardSource.indexOf("async function submit("),
      cardSource.indexOf("const passwordInfo ="),
    );
    expect(submitSource).toContain("setError(undefined);\n    setSaved(false);");
    // Never marks saved before refreshSession() confirms the updated session.
    expect(submitSource.indexOf("const session = await refreshSession();")).toBeLessThan(
      submitSource.indexOf("setSaved(true);"),
    );
    expect(submitSource).toMatch(
      /if \(!session \|\| session\.subject !== result\.subject\) \{\s*setFormOpen\(false\);\s*setSaved\(false\);\s*setError\("account\.passkey\.session"\);\s*return;\s*\}/u,
    );
    // Catch path also clears saved before reporting an error.
    const catchBlock = submitSource.slice(submitSource.indexOf("} catch (err) {"));
    expect(catchBlock).toContain("setSaved(false);");
    expect(catchBlock).toContain('"account.passkey.session"');
    expect(en["account.passkey.session"].length).toBeGreaterThan(0);
    expect(ja["account.passkey.session"].length).toBeGreaterThan(0);
  });

  test("restores keyboard focus on open, cancel, save completion, and uses Toast for status announcements", () => {
    expect(cardSource).toContain("ref={toggleRef}");
    expect(cardSource).toContain("ref={formRef}");
    expect(cardSource).toContain("ref={usernameRef}");
    expect(cardSource).toContain("ref={currentPasswordRef}");
    expect(cardSource).toContain("ref={newPasswordRef}");
    expect(cardSource).toContain("ref={confirmPasswordRef}");
    // Opening the form focuses the first mounted input without stealing focus
    // if keyboard/autofill/script interaction already moved inside the form.
    expect(cardSource).toMatch(
      /setFormOpen\(true\);\s*focusFirstInput\(\);/u,
    );
    expect(cardSource).toContain("queueMicrotask(");
    expect(cardSource).toContain(
      "if (controller.signal.aborted || !formOpen() || formRef?.contains(document.activeElement)) return;",
    );
    expect(cardSource).toContain("usernameRef?.isConnected ? usernameRef : undefined");
    expect(cardSource).toContain("currentPasswordRef?.isConnected ? currentPasswordRef : undefined");
    expect(cardSource).toContain("newPasswordRef?.isConnected ? newPasswordRef : undefined");
    // Cancel and save completion restore focus to toggleRef.
    expect(cardSource).toMatch(
      /setFormOpen\(false\);\s*setError\(undefined\);\s*restoreToggleFocus\(\);/u,
    );
    expect(cardSource).toContain("if (passwordSaved) restoreToggleFocus();");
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
