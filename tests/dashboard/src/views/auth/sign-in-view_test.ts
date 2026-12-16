import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";

const here = dirname(fileURLToPath(import.meta.url));
const signInViewSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/auth/SignInView.tsx"),
  "utf8",
);
const shellCssSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/styles/shell.css"),
  "utf8",
);
const signInCssSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/styles/sign-in.css"),
  "utf8",
);
const passwordAuthCssSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/styles/password-auth.css"),
  "utf8",
);
const runtimeCapabilitiesSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/lib/runtime-capabilities.ts"),
  "utf8",
);

describe("SignInView disabled OAuth guidance", () => {
  test("uses install-specific disabled-provider copy only when a return install is pending", () => {
    expect(signInViewSource).toContain("const noProvidersMessage = () =>");
    expect(signInViewSource).toContain(
      "const providersLoadFailedMessage = () =>",
    );
    expect(signInViewSource).toContain(
      '? "auth.noProvidersMessageWithInstall"',
    );
    expect(signInViewSource).toContain(
      '? "auth.providersLoadFailedMessageWithInstall"',
    );
    expect(signInViewSource).toContain(': "auth.noProvidersMessage"');
    expect(signInViewSource).toContain(': "auth.providersLoadFailedMessage"');
  });

  test("keeps normal sign-in copy free of install assumptions", () => {
    expect(en["auth.noProvidersMessage"].toLowerCase()).not.toContain(
      "install",
    );
    expect(en["auth.providersLoadFailedMessage"].toLowerCase()).not.toContain(
      "install",
    );
    expect(ja["auth.noProvidersMessage"]).not.toContain("追加内容");
    expect(ja["auth.providersLoadFailedMessage"]).not.toContain("追加内容");
  });

  test("keeps pending install copy explicit that the install details are preserved", () => {
    expect(en["auth.noProvidersMessageWithInstall"].toLowerCase()).toContain(
      "install details",
    );
    expect(
      en["auth.providersLoadFailedMessageWithInstall"].toLowerCase(),
    ).toContain("install details");
    expect(ja["auth.noProvidersMessageWithInstall"]).toContain("追加内容");
    expect(ja["auth.providersLoadFailedMessageWithInstall"]).toContain(
      "追加内容",
    );
  });

  test("uses retry-oriented OAuth callback failure copy instead of protocol details", () => {
    expect(signInViewSource).toContain("signInErrorMessage");
    expect(signInViewSource).toContain('"auth.retryableCallbackFailure"');
    expect(signInViewSource).toContain(
      '"auth.retryableCallbackFailureWithDetail"',
    );
    expect(en["auth.retryableCallbackFailure"]).not.toMatch(
      /code|state|provider|oauth/i,
    );
    expect(ja["auth.retryableCallbackFailure"]).not.toMatch(
      /code|state|provider|oauth/i,
    );
  });

  test("lets visitors re-check sign-in method availability without losing the install return", () => {
    expect(signInViewSource).toMatch(
      /providersLoaded\(\)\s*&&\s*!providersLoadFailed\(\)\s*&&\s*!hasEnabledProvider\(\)/,
    );
    expect(signInViewSource).toContain(
      '<button type="button" class="sign-in-retry" onClick={retryProviderCheck}>',
    );
    expect(signInViewSource).toContain('{t("auth.retryProviderCheck")}');
  });

  test("shows the pending install target name on the sign-in context", () => {
    expect(signInViewSource).toContain(
      '{pendingInstall()?.label ?? t("auth.installContextTitle")}',
    );
    expect(signInViewSource).not.toContain("ctx.sourceLabel");
    expect(en["auth.installContextAria"].toLowerCase()).toContain("app");
    expect(en["auth.installContextRootPath"].toLowerCase()).not.toContain(
      "module",
    );
    expect(ja["auth.installContextAria"]).toContain("アプリ");
    expect(ja["auth.installContextRootPath"]).not.toContain("module");
  });

  test("says what signing in is for and that it does not install a pending app", () => {
    expect(signInViewSource).toContain(
      'pendingInstall() ? t("auth.installSignInTitle") : t("auth.signIn")',
    );
    expect(signInViewSource).toContain(
      't("auth.installSignInSub", { name: pendingInstall()!.label })',
    );
    expect(en["auth.installSignInSub"]).toContain("{name}");
    expect(ja["auth.installSignInSub"]).toContain("{name}");
    expect(en["auth.installSignInSub"]).toContain("does not install it yet");
    expect(ja["auth.installSignInSub"]).toContain("サインインしただけではインストールされません");
  });

  test("renders generic provider descriptors returned by discovery", () => {
    expect(signInViewSource).toContain(
      "readonly TakosumiAccountsAuthProvider[]",
    );
    expect(signInViewSource).toContain(
      "setProviders(res.providers.filter(isDashboardOAuthProvider))",
    );
    expect(signInViewSource).toContain(
      'p.label?.trim() || t("auth.singleSignOn")',
    );
    expect(signInViewSource).not.toContain('type Provider = "google"');
    expect(signInViewSource).not.toContain('fill="#4285f4"');
  });

  test("arriving at the sign-in screen never starts an OAuth round-trip", () => {
    // The upstream IdP session outlives our cookie, so any automatic start
    // silently re-authenticates whoever that session belongs to - including
    // someone who just signed out, and including an account the visitor did
    // not intend. Signing in begins only from an explicit provider choice.
    expect(signInViewSource).not.toContain("shouldAutoStart");
    expect(signInViewSource).not.toContain("autoStartAlreadyAttempted");
    expect(signInViewSource).not.toContain("markAutoStartAttempted");
    expect(signInViewSource).not.toContain("oauth-autostart.ts");
    expect(signInViewSource).not.toContain('"/sign-in?manual=1"');
    // The only path into the upstream round-trip is the provider button.
    expect(signInViewSource).toContain("const select = (p: Provider)");
    expect(signInViewSource).toContain("rpc.auth.startUpstreamOAuth(p)");
  });

  test("uses document navigation when returning to the server-owned OIDC authorize route", () => {
    expect(signInViewSource).toContain(
      "function requiresDocumentNavigation(returnTo: string): boolean",
    );
    expect(signInViewSource).toContain('returnTo.startsWith("/oauth/")');
    expect(signInViewSource).toContain("location.assign(returnTo);");
    expect(signInViewSource).toContain("nav(returnTo, { replace: true });");
  });

  test("keeps legal policy links native and outside SPA interception with provider-neutral OSS fallbacks", () => {
    expect(signInViewSource).toContain(
      'const termsHref = () => termsContribution()?.href ?? "/legal/terms-of-service";',
    );
    expect(signInViewSource).toContain(
      'privacyContribution()?.href ?? "/legal/privacy-policy";',
    );
    expect(signInViewSource).toContain(
      'const supportHref = () => supportContribution()?.href ?? "/support";',
    );
    expect(signInViewSource).toContain(
      '<a href={termsHref()} target="_self" class="link">',
    );
    expect(signInViewSource).toContain(
      '<a href={privacyHref()} target="_self" class="link">',
    );
    expect(signInViewSource).toContain(
      '<a href={supportHref()} target="_self" class="link">',
    );
    // Solid Router treats any non-empty target as a document-navigation link.
    // `_self` preserves the existing same-tab policy while native anchors keep
    // their default keyboard activation semantics.
    const legalBlock = signInViewSource.slice(
      signInViewSource.indexOf('<p class="sign-in-terms">'),
      signInViewSource.indexOf("</p>\n    </div>") + 4,
    );
    expect(signInViewSource).not.toContain('target="_blank"');
    expect(legalBlock).not.toContain('tabindex="-1"');
    expect(signInViewSource).not.toContain('role="button"');
  });

  test("accepts legacy return_to links while normalizing onto the sign-in screen", () => {
    expect(signInViewSource).toContain("return_to?: string");
    expect(signInViewSource).toContain("params.return || params.return_to");
  });

  test("keeps provider-neutral copy in the OSS sign-in surface", () => {
    expect(signInViewSource).toContain("dashboardProductName()");
    expect(signInViewSource).toContain('t("auth.signInSub")');
    expect(signInViewSource).not.toContain("auth.signInCloud");
    expect(signInViewSource).not.toContain("isTakosumiCloudRuntime");
    for (const key of [
      "auth.signInSub",
      "auth.installSignInTitle",
      "auth.installSignInSub",
    ] as const) {
      expect(en[key].toLowerCase()).not.toMatch(/google|github|apple|microsoft/);
      expect(ja[key]).not.toMatch(/Google|GitHub|Apple|Microsoft/);
    }
    expect(runtimeCapabilitiesSource).toContain(
      "initializeTakosumiRuntimeCapabilities",
    );
    expect(runtimeCapabilitiesSource).toContain("/api/v1/capabilities");
    expect(runtimeCapabilitiesSource).not.toContain("VITE_TAKOSUMI_CLOUD");
    expect(runtimeCapabilitiesSource).not.toContain("app-staging.takosumi.com");
    expect(runtimeCapabilitiesSource).not.toContain(
      "as Record<string, string | undefined>",
    );
  });

  test("uses the provided tako.png logo without the old ink placeholder", () => {
    expect(signInViewSource).toContain("function BrandLogoMark()");
    expect(signInViewSource).toContain("auth-brand-mark");
    expect(signInViewSource).toContain(
      "<LogoMark size={48} title={dashboardProductName()} />",
    );
    expect(signInViewSource).not.toContain("img src");
    expect(signInViewSource).not.toContain("TemporaryBrandMark");
    expect(signInViewSource).not.toContain("auth.brandDraft");
    expect(signInViewSource).not.toContain("auth.brandDraftMark");
    expect(signInViewSource).not.toContain("InkBackdrop");
    expect(signInViewSource).not.toContain("InkdropMark");
    expect(ja).not.toHaveProperty("auth.brandDraft");
  });

  test("keeps the sign-in screen centered with mobile-visible appearance controls", () => {
    expect(signInViewSource).toMatch(
      /<div class="auth-flow">[\s\S]*<SignInPanel \/>[\s\S]*<ThemeSwitcher \/>[\s\S]*<\/div>/,
    );
    expect(shellCssSource).toContain("justify-content: center;");
    expect(shellCssSource).toContain("width: min(100%, 416px);");
    expect(shellCssSource).toContain("translateY(clamp(10px, 4svh, 36px))");
    expect(shellCssSource).toContain("background: transparent;");
    expect(shellCssSource).not.toContain(
      "border: 1px dashed var(--tg-line-strong)",
    );
    expect(shellCssSource).not.toContain("repeating-linear-gradient");
    expect(signInCssSource).toMatch(
      /\.auth-theme-switcher\s*\{[^}]*display:\s*inline-flex;/,
    );
    expect(signInCssSource).not.toMatch(
      /\.auth-theme-switcher\s*\{[^}]*display:\s*none;/,
    );
    expect(shellCssSource).not.toMatch(
      /\.auth-theme-switcher\s*\{[^}]*display:\s*none;/,
    );
  });

  test("a sign-in that cannot start says why instead of doing nothing", () => {
    // Plain-HTTP LAN self-host has no crypto.subtle for PKCE; the click used
    // to be a silent no-op.
    expect(signInViewSource).toContain("rpc.auth.startUpstreamOAuth(p).catch(");
    expect(signInViewSource).toContain('t("auth.startInsecureContext")');
    expect(signInViewSource).toMatch(
      /<p class="sign-in-error" role="alert">\s*\{message\(\)\}/,
    );
  });

  test("shows a stable-height provider-checking state, mirrors it to the polite status region, and moves Retry focus to the panel heading", () => {
    expect(signInViewSource).toContain('<Spinner decorative size={16} />');
    expect(signInViewSource).toMatch(
      /<div class="sign-in-buttons">\s*<Show when=\{!providersLoaded\(\)\}>\s*<p class="sign-in-checking">\s*<Spinner decorative size=\{16\} \/>\s*\{t\("auth\.providerChecking"\)\}\s*<\/p>\s*<\/Show>/u,
    );
    // Persistent polite status region announces loading as well as notices.
    const statusRegion = signInViewSource.slice(
      signInViewSource.indexOf('<p class="sr-only" role="status" aria-live="polite">'),
      signInViewSource.indexOf("</p>\n      <Show when={providersLoaded() && providersLoadFailed()}>"),
    );
    expect(statusRegion).toContain('<Show when={!providersLoaded()}>');
    expect(statusRegion).toContain('{t("auth.providerChecking")}');
    // Dead providerSubText loading branch is gone.
    const providerSubTextBlock = signInViewSource.slice(
      signInViewSource.indexOf("const providerSubText"),
      signInViewSource.indexOf("const [startError"),
    );
    expect(providerSubTextBlock).not.toContain("auth.providerChecking");
    // Retry moves focus to the panel heading before unmounting the notice box.
    expect(signInViewSource).toContain(
      '<h1 ref={headingRef} class="sign-in-title" tabindex="-1">',
    );
    expect(signInViewSource).toMatch(
      /const retryProviderCheck = \(\) => \{\s*headingRef\?\.focus\(\);\s*loadProviders\(\);\s*\};/u,
    );
    expect(signInViewSource.match(/class="sign-in-retry" onClick=\{retryProviderCheck\}/gu)).toHaveLength(2);
    // `.sign-in-checking` reserves the same 68px height as `.sign-in-btn` to avoid CLS.
    expect(shellCssSource).toMatch(/\.sign-in-btn\s*\{[^}]*min-height:\s*68px;/u);
    expect(passwordAuthCssSource).toMatch(/\.sign-in-checking\s*\{[^}]*min-height:\s*68px;/u);
    expect(en["auth.providerChecking"].length).toBeGreaterThan(0);
    expect(ja["auth.providerChecking"].length).toBeGreaterThan(0);
  });

  test("OAuth callback preserves the return URL across early returns, session refresh errors, and null sessions", () => {
    const callbackSource = signInViewSource.slice(
      signInViewSource.indexOf("export function SignInCallbackView()"),
    );
    expect(callbackSource).toContain("let intendedReturn = rpc.auth.recallOAuthReturnTo();");
    expect(callbackSource).toContain("setRetryHref(retryHrefFor(intendedReturn));");
    expect(callbackSource).toContain("export function retryHrefFor(returnTo: string): string");
    expect(callbackSource).toContain("safeOAuthReturnTo(returnTo)");
    // Preserves return destination even on missing code / access_denied early return.
    expect(callbackSource.indexOf("setRetryHref(retryHrefFor(intendedReturn));")).toBeLessThan(
      callbackSource.indexOf('setError(t("auth.retryableCallbackFailure"));'),
    );
    // Updates intendedReturn after completeUpstreamOAuth clears sessionStorage,
    // and verifies refreshSession() returns a non-null session before navigating.
    const thenIndex = callbackSource.indexOf(".then(async ({ returnTo }");
    const catchIndex = callbackSource.indexOf(".catch(");
    const thenBlock = callbackSource.slice(thenIndex, catchIndex);
    const catchBlock = callbackSource.slice(catchIndex, callbackSource.indexOf("return ("));
    expect(thenBlock).toContain("intendedReturn = returnTo;");
    expect(thenBlock).toContain("const session = await refreshSession();");
    expect(thenBlock.indexOf("intendedReturn = returnTo;")).toBeLessThan(
      thenBlock.indexOf("const session = await refreshSession();"),
    );
    expect(thenBlock).toContain("if (!session) {");
    expect(thenBlock).toContain('setError(t("auth.passkeySessionFailed"));');
    expect(thenBlock.indexOf("if (!session) {")).toBeLessThan(
      thenBlock.indexOf("location.assign(returnTo);"),
    );
    expect(catchBlock).toContain("setRetryHref(retryHrefFor(intendedReturn));");
    expect(catchBlock).not.toContain("recallOAuthReturnTo()");
    expect(en["auth.passkeySessionFailed"].length).toBeGreaterThan(0);
    expect(ja["auth.passkeySessionFailed"].length).toBeGreaterThan(0);
  });

  test("Passkey button matches the 3-column sign-in button layout with KeyRound and ArrowRight", () => {
    const passkeyBlock = signInViewSource.slice(
      signInViewSource.indexOf("<Show when={canUsePasskey()}>"),
      signInViewSource.indexOf("{providers().map("),
    );
    expect(passkeyBlock).toContain('<KeyRound size={20} aria-hidden="true" />');
    expect(passkeyBlock).toContain('<ArrowRight class="sign-in-arrow" size={16} aria-hidden="true" />');
  });

  test("shared sign-in sanitizes return via hostedLoginPath, navigates with assign, and resets pending state on bfcache pageshow", () => {
    expect(signInViewSource).toContain("const sharedSignInHref = () => hostedLoginPath(returnParam());");
    const sharedButtonBlock = signInViewSource.slice(
      signInViewSource.indexOf("<Show when={sharedAuth()}>"),
      signInViewSource.indexOf("<Show when={canUsePasskey()}>"),
    );
    expect(sharedButtonBlock).toContain('navigationMode: "assign"');
    expect(sharedButtonBlock).toContain("fallbackHref: sharedSignInHref()");
    const pageshowBlock = signInViewSource.slice(
      signInViewSource.indexOf("const restoreSignInChoices"),
      signInViewSource.indexOf("onCleanup(() =>"),
    );
    expect(pageshowBlock).toContain("if (!event.persisted) return;");
    expect(pageshowBlock).toContain("setSharedSignInPending(false);");
  });

  test("Wave 9A: SignInView adds post-navigate recovery timers and OAuth/Passkey spinners; PasswordSignIn clears result on unconfirmed session", () => {
    const passwordSignInSource = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/auth/PasswordSignIn.tsx"),
      "utf8",
    );
    expect(signInViewSource).toContain("HOSTED_BROWSER_LOGIN_POST_NAVIGATE_RESET_MS");
    expect(signInViewSource).toContain("schedulePostNavigateReset(() => setOauthPendingProvider(undefined))");
    expect(signInViewSource).toContain("schedulePostNavigateReset(() => setSharedSignInPending(false))");
    expect(signInViewSource).toContain("const [oauthPendingProvider, setOauthPendingProvider] = createSignal<Provider | undefined>(undefined);");
    expect(signInViewSource).toContain('aria-busy={passkeyPending() ? "true" : undefined}');
    expect(signInViewSource).toContain('aria-busy={oauthPendingProvider() === p.id ? "true" : undefined}');
    expect(signInViewSource.match(/<Spinner decorative size=\{18\} \/>/gu)?.length).toBe(3);

    expect(passwordSignInSource).toMatch(
      /if \(!session \|\| session\.subject !== value\.subject\) \{\s*setResult\(undefined\);\s*setError\("auth\.passkeySessionFailed"\);\s*return false;\s*\}/u,
    );
    expect(passwordSignInSource).toContain("<Show when={result() && error()}>");
    expect(passwordSignInSource).toContain('{t("auth.signIn")}');
  });
});
