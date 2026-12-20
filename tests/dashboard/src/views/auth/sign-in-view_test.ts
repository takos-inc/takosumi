import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";
import {
  clearPlatformContributionsCache,
  loadPlatformContributions,
} from "../../../../../dashboard/src/lib/platform-contributions.ts";
import {
  clearSession,
  registerSessionReset,
} from "../../../../../dashboard/src/views/account/lib/session.ts";

const here = dirname(fileURLToPath(import.meta.url));
const signInViewSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/auth/SignInView.tsx"),
  "utf8",
);
const standaloneMethodsSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/auth/StandaloneSignInMethods.tsx"),
  "utf8",
);
const signInCallbackViewSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/views/auth/SignInCallbackView.tsx"),
  "utf8",
);
const indexSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/index.tsx"),
  "utf8",
);
const viteConfigSource = readFileSync(
  resolve(here, "../../../../../dashboard/vite.config.ts"),
  "utf8",
);
const authPanelCssSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/styles/auth-panel.css"),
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
    expect(signInCallbackViewSource).toContain("signInErrorMessage");
    expect(signInCallbackViewSource).toContain('"auth.retryableCallbackFailure"');
    expect(signInCallbackViewSource).toContain(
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
    expect(standaloneMethodsSource).toContain(
      'p.label?.trim() || t("auth.singleSignOn")',
    );
    expect(signInViewSource).not.toContain('type Provider = "google"');
    expect(signInViewSource).not.toContain('fill="#4285f4"');
    expect(standaloneMethodsSource).not.toContain('type Provider = "google"');
    expect(standaloneMethodsSource).not.toContain('fill="#4285f4"');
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
    expect(standaloneMethodsSource).toContain("const select = (p: Provider)");
    expect(standaloneMethodsSource).toContain('routeModule(() => import("../account/lib/auth.ts"))');
    expect(standaloneMethodsSource).toContain("auth.startUpstreamOAuth(p)");
  });

  test("uses document navigation when returning to the server-owned OIDC authorize route", () => {
    expect(standaloneMethodsSource).toContain(
      "function requiresDocumentNavigation(returnTo: string): boolean",
    );
    expect(standaloneMethodsSource).toContain('returnTo.startsWith("/oauth/")');
    expect(signInCallbackViewSource).toContain(
      "function requiresDocumentNavigation(returnTo: string): boolean",
    );
    expect(signInCallbackViewSource).toContain('returnTo.startsWith("/oauth/")');
    expect(signInCallbackViewSource).toContain("location.assign(destination);");
    expect(signInCallbackViewSource).toContain("nav(destination, { replace: true });");
    expect(signInCallbackViewSource).toContain("navigateTo(returnTo);");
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
    expect(authPanelCssSource).toContain("justify-content: center;");
    expect(signInCssSource).toContain("width: min(100%, 416px);");
    expect(signInCssSource).toContain("translateY(clamp(10px, 4svh, 36px))");
    expect(signInCssSource).toContain("background: transparent;");
    expect(authPanelCssSource).not.toContain(
      "border: 1px dashed var(--tg-line-strong)",
    );
    expect(authPanelCssSource).not.toContain("repeating-linear-gradient");
    expect(signInCssSource).not.toContain(
      "border: 1px dashed var(--tg-line-strong)",
    );
    expect(signInCssSource).not.toContain("repeating-linear-gradient");
    expect(signInCssSource).toMatch(
      /\.auth-theme-switcher\s*\{[^}]*display:\s*inline-flex;/,
    );
    expect(signInCssSource).not.toMatch(
      /\.auth-theme-switcher\s*\{[^}]*display:\s*none;/,
    );
    expect(authPanelCssSource).not.toMatch(
      /\.auth-theme-switcher\s*\{[^}]*display:\s*none;/,
    );
    expect(shellCssSource).not.toMatch(
      /\.auth-theme-switcher\s*\{[^}]*display:\s*none;/,
    );
  });

  test("a sign-in that cannot start says why instead of doing nothing", () => {
    // Plain-HTTP LAN self-host has no crypto.subtle for PKCE; the click used
    // to be a silent no-op.
    const selectBlock = standaloneMethodsSource.slice(
      standaloneMethodsSource.indexOf("const select = (p: Provider)"),
      standaloneMethodsSource.indexOf("const returnParam ="),
    );
    expect(selectBlock).toContain("loadAuthModule()");
    expect(selectBlock).toContain("auth.startUpstreamOAuth(p)");
    expect(selectBlock).toContain(".catch((error) => {");
    expect(standaloneMethodsSource).toContain('t("auth.startInsecureContext")');
    expect(standaloneMethodsSource).toMatch(
      /<p class="sign-in-error" role="alert">\s*\{message\(\)\}/,
    );
  });

  test("shows a stable-height provider-checking state, mirrors it to the polite status region, and moves Retry focus to the panel heading", () => {
    expect(signInViewSource).toContain('<SignInSpinner size={16} />');
    expect(signInViewSource).toContain('<span class="tg-spinner" aria-hidden="true">');
    expect(signInViewSource).toMatch(
      /<div class="sign-in-buttons">\s*<Show when=\{!providersLoaded\(\)\}>\s*<p class="sign-in-checking">\s*<SignInSpinner size=\{16\} \/>\s*\{t\("auth\.providerChecking"\)\}\s*<\/p>\s*<\/Show>/u,
    );
    // Persistent polite status region announces loading as well as notices.
    const statusRegion = signInViewSource.slice(
      signInViewSource.indexOf('<p class="sr-only" role="status" aria-live="polite">'),
      signInViewSource.indexOf("</p>\n      <Show when={providersLoaded() && providersLoadFailed()}>"),
    );
    expect(statusRegion).toContain('<Show when={!providersLoaded()}>');
    expect(statusRegion).toContain('{t("auth.providerChecking")}');
    // Dead providerSubText loading branch is gone.
    const providerSubTextBlock = standaloneMethodsSource.slice(
      standaloneMethodsSource.indexOf("const providerSubText"),
      standaloneMethodsSource.indexOf("const select ="),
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
    expect(signInCssSource).toMatch(/\.sign-in-btn\s*\{[^}]*min-height:\s*68px;/u);
    expect(signInCssSource).toMatch(/\.sign-in-checking\s*\{[^}]*min-height:\s*68px;/u);
    expect(en["auth.providerChecking"].length).toBeGreaterThan(0);
    expect(ja["auth.providerChecking"].length).toBeGreaterThan(0);
  });

  test("OAuth callback preserves the return URL across early returns, session refresh errors, and null sessions", () => {
    const callbackSource = signInCallbackViewSource.slice(
      signInCallbackViewSource.indexOf("export function SignInCallbackView()"),
    );
    expect(callbackSource).toContain("let intendedReturn = recallOAuthReturnTo();");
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
      thenBlock.indexOf("navigateTo(returnTo);"),
    );
    expect(catchBlock).toContain("setRetryHref(retryHrefFor(intendedReturn));");
    expect(catchBlock).not.toContain("recallOAuthReturnTo()");
    expect(en["auth.passkeySessionFailed"].length).toBeGreaterThan(0);
    expect(ja["auth.passkeySessionFailed"].length).toBeGreaterThan(0);
  });

  test("Passkey button matches the 3-column sign-in button layout with KeyRound and ArrowRight", () => {
    const passkeyBlock = standaloneMethodsSource.slice(
      standaloneMethodsSource.indexOf("<Show when={canUsePasskey()}>"),
      standaloneMethodsSource.indexOf("{props.providers.map("),
    );
    expect(passkeyBlock).toContain('<KeyRound size={20} aria-hidden="true" />');
    expect(passkeyBlock).toContain('<ArrowRight class="sign-in-arrow" size={16} aria-hidden="true" />');
  });

  test("shared sign-in sanitizes return via hostedLoginPath, navigates with assign, and resets pending state on bfcache pageshow", () => {
    expect(signInViewSource).toContain("const sharedSignInHref = () => hostedLoginPath(returnParam());");
    const sharedButtonBlock = signInViewSource.slice(
      signInViewSource.indexOf("<Show when={sharedAuth()}>"),
      signInViewSource.indexOf("<Show when={providersLoaded() && !sharedAuth() && hasStandaloneMethods()}>"),
    );
    expect(sharedButtonBlock).toContain('navigationMode: "assign"');
    expect(sharedButtonBlock).toContain("fallbackHref: sharedSignInHref()");
    const restoreStart = signInViewSource.indexOf("const restoreSignInChoices");
    const pageshowBlock = signInViewSource.slice(
      restoreStart,
      signInViewSource.indexOf("onCleanup(() =>", restoreStart),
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
    expect(standaloneMethodsSource).toContain("schedulePostNavigateReset(() => setOauthPendingProvider(undefined))");
    expect(signInViewSource).toContain("schedulePostNavigateReset(() => setSharedSignInPending(false))");
    expect(standaloneMethodsSource).toContain("const [oauthPendingProvider, setOauthPendingProvider] = createSignal<");
    expect(standaloneMethodsSource).toContain('aria-busy={passkeyPending() ? "true" : undefined}');
    expect(standaloneMethodsSource).toContain('aria-busy={oauthPendingProvider() === p.id ? "true" : undefined}');
    expect(
      (signInViewSource.match(/<SignInSpinner size=\{18\} \/>/gu)?.length ?? 0) +
        (standaloneMethodsSource.match(/<SignInSpinner size=\{18\} \/>/gu)?.length ?? 0),
    ).toBe(3);

    expect(passwordSignInSource).toMatch(
      /if \(!session \|\| session\.subject !== value\.subject\) \{\s*setResult\(undefined\);\s*setError\("auth\.passkeySessionFailed"\);\s*return false;\s*\}/u,
    );
    expect(passwordSignInSource).toContain("<Show when={result() && error()}>");
    expect(passwordSignInSource).toContain('{t("auth.signIn")}');
  });

  test("Wave 10A: SignInView decouples public /sign-in from session, controls, api/http, PasswordSignIn, passkey, and SignInCallbackView", async () => {
    // Zero static runtime imports of heavy signed-in/auth/UI bundles on `/sign-in`.
    expect(signInViewSource).not.toContain('from "../account/lib/api.ts"');
    expect(signInViewSource).not.toContain('from "../account/lib/http.ts"');
    expect(signInViewSource).not.toContain('from "../account/lib/session.ts"');
    expect(signInViewSource).not.toContain('from "../account/lib/auth.ts"');
    expect(signInViewSource).not.toContain('from "./PasswordSignIn.tsx"');
    expect(signInViewSource).not.toContain('from "../../components/ui/index.ts"');
    expect(signInViewSource).not.toContain('import "../../styles/password-auth.css"');
    expect(signInViewSource).not.toContain("function SignInCallbackView");
    expect(signInViewSource).not.toContain("export { SignInCallbackView");
    // Only type-only import from passkey-sign-in.ts (runtime loaded on click inside lazy StandaloneSignInMethods).
    expect(signInViewSource).not.toContain('passkey-sign-in.ts');
    expect(standaloneMethodsSource).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\/passkey-sign-in\.ts"/mu);
    expect(signInViewSource).toContain('const StandaloneSignInMethods = lazy(');
    expect(standaloneMethodsSource).toContain('const PasswordSignIn = lazy(routeModule(() => import("./PasswordSignIn.tsx")));');
    expect(standaloneMethodsSource).toContain('<Show when={props.password?.enabled}>');
    expect(signInViewSource).toContain("<ErrorBoundary");
    expect(signInViewSource).toContain("<Suspense");
    expect(signInViewSource).toContain('const AUTH_PROVIDERS_PATH = "/api/v1/auth/providers";');
    expect(signInViewSource).toContain('credentials: "include"');

    // Router splits callback route and loads auth-panel.css instead of shell.css at startup.
    expect(indexSource).toContain('import "./styles/auth-panel.css";');
    expect(indexSource).not.toContain('import "./styles/shell.css";');
    expect(indexSource).toContain('() => import("./views/auth/SignInCallbackView.tsx")');

    // Vite places hosted-login ahead of session and lucide-icon ahead of controls.
    expect(viteConfigSource.indexOf('name: "hosted-login"')).toBeGreaterThan(-1);
    expect(viteConfigSource.indexOf('name: "hosted-login"')).toBeLessThan(
      viteConfigSource.indexOf('name: "session"'),
    );
    expect(viteConfigSource.indexOf('name: "lucide-icon"')).toBeGreaterThan(-1);
    expect(viteConfigSource.indexOf('name: "lucide-icon"')).toBeLessThan(
      viteConfigSource.indexOf('name: "controls"'),
    );

    // Session reset registry clears platform contributions cache on clearSession().
    const realFetch = globalThis.fetch;
    let resetCalls = 0;
    const unsubscribe = registerSessionReset(() => {
      resetCalls += 1;
    });
    let fetchCount = 0;
    try {
      clearPlatformContributionsCache();
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        if (String(input) === "/__takosumi/platform/contributions") {
          fetchCount += 1;
          return Response.json({
            kind: "takosumi.platform-extension-contributions@v1",
            generatedAt: "2026-12-16T00:00:00.000Z",
            contributions: [
              { id: `c_${fetchCount}`, slot: "legal.terms", href: "/legal/terms", label: "Terms" },
            ],
          });
        }
        throw new Error(`unexpected fetch: ${String(input)}`);
      }) as typeof fetch;

      expect((await loadPlatformContributions())?.contributions[0]?.id).toBe("c_1");
      expect((await loadPlatformContributions())?.contributions[0]?.id).toBe("c_1");
      expect(fetchCount).toBe(1);

      clearSession();
      expect(resetCalls).toBe(1);
      expect((await loadPlatformContributions())?.contributions[0]?.id).toBe("c_2");
      expect(fetchCount).toBe(2);
    } finally {
      unsubscribe();
      clearPlatformContributionsCache();
      globalThis.fetch = realFetch;
    }
  });

  test("Wave 10A: PasswordSignInLoadError rethrows unexpected errors before hooks and recovers stale/offline route modules", () => {
    const loadErrorBlock = standaloneMethodsSource.slice(
      standaloneMethodsSource.indexOf("function PasswordSignInLoadError("),
      standaloneMethodsSource.indexOf("function passkeyBrowserAvailable("),
    );
    expect(loadErrorBlock).toContain("const unrequested = props.err instanceof OfflineRouteError;");
    expect(loadErrorBlock).toContain("Boolean(failedRouteModule(props.err)) || isLikelyStaleAssetError(props.err)");
    expect(loadErrorBlock).toContain("if (!unrequested && !staleAsset) throw props.err;");
    // Unexpected errors must rethrow BEFORE reactive hooks/listeners are registered.
    expect(loadErrorBlock.indexOf("if (!unrequested && !staleAsset) throw props.err;")).toBeLessThan(
      loadErrorBlock.indexOf("createOfflineState()"),
    );
    expect(loadErrorBlock).toContain('console.error("[dashboard] Password sign-in load error", props.err);');
    expect(loadErrorBlock).toContain("if (!offline()) reloadForStaleAsset(props.err);");
    expect(loadErrorBlock).toContain("onCleanup(() => cancelDashboardRecovery(props.err));");
    expect(loadErrorBlock).toContain('"errorBoundary.offlineTitle"');
    expect(loadErrorBlock).toContain('"errorBoundary.routeReconnected"');
    expect(loadErrorBlock).toContain('t("errorBoundary.title")');
    expect(loadErrorBlock).toContain('"errorBoundary.routeOffline"');
    expect(loadErrorBlock).toContain('"errorBoundary.body"');
    expect(loadErrorBlock).toContain('t("errorBoundary.reload")');
    expect(loadErrorBlock).toContain("onClick={() => reloadDashboard(props.err)}");
    expect(loadErrorBlock).toContain("disabled={offline() || checkingDashboardAsset(props.err)}");
    expect(loadErrorBlock).toContain('aria-busy={checkingDashboardAsset(props.err) ? "true" : undefined}');
    expect(loadErrorBlock).toContain('t("errorBoundary.tryAgain")');
    expect(loadErrorBlock).toContain("disabled={offline()}");
    expect(loadErrorBlock).toContain("onClick={() => props.reset()}");
    expect(loadErrorBlock).not.toContain("errorBoundary.routeInterrupted");

    // Dynamic routeModule loaders in select() and startPasskey() also classify
    // OfflineRouteError / stale-asset failures and cancel recovery on cleanup.
    const selectBlock = standaloneMethodsSource.slice(
      standaloneMethodsSource.indexOf("const select = (p: Provider)"),
      standaloneMethodsSource.indexOf("const returnParam ="),
    );
    const passkeyBlock = standaloneMethodsSource.slice(
      standaloneMethodsSource.indexOf("const startPasskey = async () =>"),
      standaloneMethodsSource.indexOf("const message = () =>"),
    );
    expect(selectBlock).toContain("error instanceof OfflineRouteError");
    expect(selectBlock).toContain("Boolean(failedRouteModule(error)) ||");
    expect(selectBlock).toContain("isLikelyStaleAssetError(error)");
    expect(selectBlock).toContain("triggerStaleRecovery(error);");
    expect(selectBlock).toContain('"errorBoundary.routeOffline"');
    expect(selectBlock).toContain('"errorBoundary.body"');
    expect(passkeyBlock).toContain("error instanceof OfflineRouteError");
    expect(passkeyBlock).toContain("Boolean(failedRouteModule(error)) ||");
    expect(passkeyBlock).toContain("isLikelyStaleAssetError(error)");
    expect(passkeyBlock).toContain("triggerStaleRecovery(error);");
    expect(passkeyBlock).toContain('"errorBoundary.routeOffline"');
    expect(passkeyBlock).toContain('"errorBoundary.body"');
    expect(standaloneMethodsSource).toContain("cancelDashboardRecovery(staleError);");
  });

  test("Wave 11C: PasswordSignIn decouples from controls/session/http/auth and SignInView defers installReturnContext on bare /sign-in", async () => {
    const passwordSignInSource = readFileSync(
      resolve(here, "../../../../../dashboard/src/views/auth/PasswordSignIn.tsx"),
      "utf8",
    );
    const oauthReturnToSource = readFileSync(
      resolve(here, "../../../../../dashboard/src/lib/oauth-return-to.ts"),
      "utf8",
    );
    const oauthReturnTo = await import(
      "../../../../../dashboard/src/lib/oauth-return-to.ts"
    );
    const accountAuth = await import(
      "../../../../../dashboard/src/views/account/lib/auth.ts"
    );

    // 1. oauth-return-to.ts is pure/zero-dep and re-exported identically from auth.ts.
    expect(oauthReturnToSource).not.toMatch(/^\s*import\s/mu);
    expect(accountAuth.safeOAuthReturnTo).toBe(oauthReturnTo.safeOAuthReturnTo);
    expect(oauthReturnTo.safeOAuthReturnTo("/account?from=password#profile")).toBe(
      "/account?from=password#profile",
    );
    expect(oauthReturnTo.safeOAuthReturnTo("//evil.example/x")).toBe("/");

    // 2. PasswordSignIn has zero static runtime imports of heavy signed-in/UI/API modules.
    expect(passwordSignInSource).not.toContain('from "../../components/ui/');
    expect(passwordSignInSource).not.toContain('from "../account/lib/auth.ts"');
    expect(passwordSignInSource).not.toContain('from "../account/lib/session.ts"');
    expect(passwordSignInSource).not.toContain('from "../account/lib/password-auth.ts"');
    expect(passwordSignInSource).not.toContain('from "../account/lib/http.ts"');
    expect(passwordSignInSource).not.toContain('from "lucide-solid"');
    expect(passwordSignInSource).not.toContain("control-api");
    expect(passwordSignInSource).toContain('from "../../lib/oauth-return-to.ts"');
    expect(passwordSignInSource).toContain('routeModule(\n  () => import("../account/lib/session.ts")');

    // Semantic HTML, ARIA, CSS classes, and generic error handling match PasswordAuth E2E contracts.
    expect(passwordSignInSource).toContain('<div class="tg-field">');
    expect(passwordSignInSource).toContain('<label class="tg-field-label" for={usernameId}>');
    expect(passwordSignInSource).toContain('<label class="tg-field-label" for={passwordId}>');
    expect(passwordSignInSource).toContain('<span class="tg-field-required" aria-hidden="true">*</span>');
    expect(passwordSignInSource).toContain('class="tg-input"');
    expect(passwordSignInSource).toContain('aria-label={t("password.username")}');
    expect(passwordSignInSource).toContain('aria-label={t("password.password")}');
    expect(passwordSignInSource).toContain('aria-required="true"');
    expect(passwordSignInSource).toContain('class="tg-btn tg-btn-primary"');
    expect(passwordSignInSource).toContain('class="tg-btn tg-btn-secondary"');
    expect(passwordSignInSource).toContain('class="tg-btn-spinner"');
    expect(passwordSignInSource).toContain('aria-busy={busy() ? "true" : undefined}');
    expect(passwordSignInSource).toContain('aria-disabled={submitAriaDisabled()}');
    expect(passwordSignInSource).toContain('<p class="sign-in-error" role="alert">');
    expect(passwordSignInSource).not.toContain("error_description");
    expect(passwordSignInSource).toContain("OfflineRouteError");
    expect(passwordSignInSource).toContain("failedRouteModule(error)");
    expect(passwordSignInSource).toContain("isLikelyStaleAssetError(error)");

    // Execute PasswordSignIn's local fetch + status mapper directly against synthetic HTTP responses.
    const helperStart = passwordSignInSource.indexOf("const PASSWORD_LOGIN_PATH =");
    const helperEnd = passwordSignInSource.indexOf("export default function PasswordSignIn");
    const helperSnippet = passwordSignInSource
      .slice(helperStart, helperEnd)
      .replace(/const loadSessionModule = routeModule\([\s\S]*?\);\n*/u, "");
    const { authenticateWithPassword, passwordErrorKey } = new Function(
      `${new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(helperSnippet)}\nreturn { authenticateWithPassword, passwordErrorKey };`,
    )() as {
      authenticateWithPassword: (
        u: string,
        p: string,
        signal?: AbortSignal,
      ) => Promise<{ readonly subject: string }>;
      passwordErrorKey: (error: unknown) => string;
    };

    const realFetch = globalThis.fetch;
    try {
      let lastRequest: { url: string; init?: RequestInit } | undefined;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        lastRequest = { url: String(input), init };
        return Response.json({ subject: "sub_pw_1" });
      }) as typeof fetch;
      expect(await authenticateWithPassword("  alice  ", "secret-phrase")).toEqual({
        subject: "sub_pw_1",
      });
      expect(lastRequest?.url).toBe("/api/v1/auth/password/login");
      expect(lastRequest?.init?.method).toBe("POST");
      expect(lastRequest?.init?.credentials).toBe("include");
      expect(JSON.parse(String(lastRequest?.init?.body))).toEqual({
        username: "alice",
        password: "secret-phrase",
      });

      for (const [status, expectedKey] of [
        [429, "password.error.rateLimited"],
        [404, "password.error.unavailable"],
        [503, "password.error.unavailable"],
        [401, "password.error.credentials"],
        [403, "password.error.credentials"],
        [500, "password.error.failed"],
      ] as const) {
        globalThis.fetch = (async () =>
          Response.json(
            { error: "invalid_credentials", error_description: "private detail" },
            { status },
          )) as typeof fetch;
        let thrown: unknown;
        try {
          await authenticateWithPassword("alice", "wrong");
        } catch (err) {
          thrown = err;
        }
        expect(passwordErrorKey(thrown)).toBe(expectedKey);
      }

      // Missing subject fails closed to password.error.failed.
      globalThis.fetch = (async () => Response.json({ subject: "" })) as typeof fetch;
      let missingSubErr: unknown;
      try {
        await authenticateWithPassword("alice", "secret");
      } catch (err) {
        missingSubErr = err;
      }
      expect(passwordErrorKey(missingSubErr)).toBe("password.error.failed");
    } finally {
      globalThis.fetch = realFetch;
    }

    // 3. SignInView defers install-return-context.ts behind a non-suspending /new? check.
    expect(signInViewSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/install-return-context\.ts"/mu,
    );
    expect(signInViewSource).toContain(
      'import type { InstallReturnContext } from "../../lib/install-return-context.ts";',
    );
    expect(signInViewSource).toMatch(
      /import\(\s*"\.\.\/\.\.\/lib\/install-return-context\.ts"\s*,?\s*\)/u,
    );
    expect(signInViewSource).toContain('safe.startsWith("/new?")');
    expect(signInViewSource).toContain('pendingInstallResource.state === "ready"');
    expect(signInViewSource).toContain("pendingInstallResource.latest");
    expect(signInViewSource).not.toContain("untrack(() => pendingInstallResource.latest)");
    expect(signInViewSource).not.toContain("resource-read.ts");
    expect(signInViewSource).toContain('from "../../lib/oauth-return-to.ts"');
    expect(viteConfigSource).toContain("oauth-return-to");
  });
});
