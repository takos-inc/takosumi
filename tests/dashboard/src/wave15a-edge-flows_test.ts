/**
 * Cycle 8 Wave 15 Track A: Auth/Recovery, Store, Billing, Account & App Edge
 * Flows & A11y Hardening.
 *
 * Combines real behavioral tests (TCS pending server state, LegalView support
 * URL validation, SignInCallbackView opaque HTTP/transport error mapping) with
 * source-level contract guards across every Wave 15A surface.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../dashboard/src/i18n/ja.ts";
import { ApiError } from "../../../dashboard/src/lib/account-api-error.ts";
import { OfflineRouteError } from "../../../dashboard/src/lib/offline.ts";
import {
  initTcsState,
  tcsCatalogHealth,
  loadMoreTcs,
  retryFailedTcs,
} from "../../../dashboard/src/lib/tcs-aggregate.ts";
import type { TcsServer } from "../../../dashboard/src/lib/tcs-servers.ts";

const dashboardRoot = resolve(import.meta.dir, "../../../dashboard/src");

function readDashboard(relPath: string): string {
  return readFileSync(resolve(dashboardRoot, relPath), "utf8");
}

function makeTranslator(dict: Record<string, string>) {
  return (key: string, params?: Record<string, string | number>): string => {
    const raw = dict[key] ?? key;
    if (!params) return raw;
    return raw.replace(/\{(\w+)\}/gu, (_, name: string) =>
      name in params ? String(params[name]) : `{${name}}`,
    );
  };
}

/**
 * Compile and bind a pure exported helper from a TSX view module (stripping
 * Solid/CSS/router imports) so behavioral unit tests exercise the exact source
 * logic without needing a browser bundler.
 */
function loadSafeSupportUrl(): (raw: string | undefined) => string | undefined {
  const source = readDashboard("views/legal/LegalView.tsx");
  const start = source.indexOf("export function safeSupportUrl(");
  const end = source.indexOf("export default function LegalView");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const snippet = source.slice(start, end).replace("export function ", "function ");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(snippet);
  const factory = new Function(`${js}\nreturn safeSupportUrl;`) as () => (
    raw: string | undefined,
  ) => string | undefined;
  return factory();
}

function loadSignInErrorMessage(): (
  err: unknown,
  translate?: (key: string, params?: Record<string, string | number>) => string,
) => string {
  const source = readDashboard("views/auth/SignInCallbackView.tsx");
  const start = source.indexOf("const BARE_HTTP_STATUS_RE =");
  const end = source.indexOf("export function SignInCallbackView()");
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const snippet = source
    .slice(start, end)
    .replace("export function signInErrorMessage(", "function signInErrorMessage(")
    .replace("translate: typeof t = t,", "translate,");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(snippet);
  const factory = new Function(
    "ApiError",
    "OfflineRouteError",
    `${js}\nreturn signInErrorMessage;`,
  ) as (
    apiErrorCtor: typeof ApiError,
    offlineErrorCtor: typeof OfflineRouteError,
  ) => (
    err: unknown,
    translate?: (key: string, params?: Record<string, string | number>) => string,
  ) => string;
  return factory(ApiError, OfflineRouteError);
}

describe("Wave 15A: Auth & Error Recovery", () => {
  test("SignInCallbackView maps opaque HTTP/transport errors cleanly in JA and EN, recovers existing sessions, and focuses error heading", () => {
    const signInErrorMessage = loadSignInErrorMessage();
    const tJa = makeTranslator(ja);
    const tEn = makeTranslator(en);

    // 5xx / status 0 / HTTP status fallback / network / generic phrases never leak English into JA.
    const opaqueSamples: unknown[] = [
      new ApiError(502, undefined, "502 Bad Gateway", undefined, true),
      new ApiError(500, "internal_error", "Internal Server Error"),
      new ApiError(0, "network_error", "Failed to fetch"),
      new ApiError(400, undefined, "400 Bad Request", undefined, true),
      new TypeError("Failed to fetch"),
      new Error("Load failed"),
      new Error("Gateway Timeout"),
      new Error("oauth flow was not started in this tab"),
      new Error("Internal Server Error"),
    ];
    for (const sample of opaqueSamples) {
      const jaMsg = signInErrorMessage(sample, tJa);
      const enMsg = signInErrorMessage(sample, tEn);
      expect(jaMsg).toBe(ja["auth.retryableCallbackFailure"]);
      expect(enMsg).toBe(en["auth.retryableCallbackFailure"]);
      expect(jaMsg).not.toContain("Failed to fetch");
      expect(jaMsg).not.toContain("Bad Gateway");
      expect(jaMsg).not.toContain("Internal Server Error");
    }

    // OfflineRouteError maps to localized offline copy.
    expect(signInErrorMessage(new OfflineRouteError(), tJa)).toBe(
      ja["errorBoundary.routeOffline"],
    );
    expect(signInErrorMessage(new OfflineRouteError(), tEn)).toBe(
      en["errorBoundary.routeOffline"],
    );

    // Actionable 4xx detail still passes through the localized wrapper.
    const detailErr = new ApiError(400, "email_domain_denied", "Email domain not allowed");
    expect(signInErrorMessage(detailErr, tJa)).toContain("Email domain not allowed");
    expect(signInErrorMessage(detailErr, tEn)).toContain("Email domain not allowed");

    // Structural guarantees: session recovery + retry action + error heading focus + locale-reactive title + self-callback guard.
    const src = readDashboard("views/auth/SignInCallbackView.tsx");
    expect(src).toContain('if (error()) setDocumentTitle(t("auth.failed"));');
    expect(src).toContain("const recheckSession = async () =>");
    expect(src).toContain("const recovered = await refreshSession().catch(() => null);");
    expect(src).toContain('returnTo === "/sign-in/callback" ||');
    expect(src).toContain('ref={errorHeadingRef} class="sign-in-title" tabindex="-1"');
    expect(src).toContain("errorHeadingRef.focus({ preventScroll: true });");
    expect(src).toContain('aria-busy={recheckingSession() ? "true" : undefined}');
    expect(src).not.toContain("disabled={recheckingSession()}");
  });

  test("AuthGuard guards Sign in again with busy lock, 12s reset timer, Retry mutex, and localized offline state", () => {
    const src = readDashboard("views/account/components/auth/AuthGuard.tsx");
    expect(src).toContain("const SIGN_IN_RESET_MS = 12_000;");
    expect(src).toContain("const [signingIn, setSigningIn] = createSignal(false);");
    expect(src).toContain("const [retrying, setRetrying] = createSignal(false);");
    expect(src).toContain("if (signingIn() || retrying() || offline()) return;");
    expect(src).toContain("clearSigningIn();");
    expect(src).toContain("scheduleSigningInReset();");
    expect(src).toContain("busy={signingIn()}");
    expect(src).toContain("disabled={retrying()}");
    expect(src).toContain('aria-disabled={offline() ? "true" : undefined}');
    expect(src).toContain("busy={retrying()}");
    expect(src).toContain("disabled={signingIn()}");
    expect(src).toContain('t("errorBoundary.offlineTitle")');
    expect(src).toContain('t("errorBoundary.routeOffline")');
    expect(src).toContain('ref={errorHeadingRef}');
    expect(src).toContain('tabindex="-1"');
    expect(src).toContain("errorHeadingRef.focus({ preventScroll: true });");
  });

  test("SignInView & PasswordSignIn avoid self-busy focus eviction, add post-navigate reset timers, and guard IME Enter", () => {
    const standalone = readDashboard("views/auth/StandaloneSignInMethods.tsx");
    expect(standalone).toContain("disabled={passwordPending() || oauthPending()}");
    expect(standalone).toContain(
      "disabled={!isEnabled(p.id) || passwordPending() || passkeyPending() || (oauthPending() && oauthPendingProvider() !== p.id)}",
    );
    expect(standalone).toContain("schedulePostNavigateReset(() => setPasskeyPending(false));");

    const pw = readDashboard("views/auth/PasswordSignIn.tsx");
    expect(pw).toContain("import { isImeComposing } from \"../../lib/ime.ts\";");
    expect(pw).toContain("if (event.key === \"Enter\" && isImeComposing(event))");
    expect(pw).toContain("readOnly={busy()}");
    expect(pw.match(/readOnly=\{busy\(\)\}/gu)?.length).toBe(2);
    expect(pw).toContain("POST_NAVIGATE_RESET_MS");
    expect(pw).toContain("clearPostNavigateResetTimer");
    expect(pw).toContain('window.addEventListener("pageshow", restorePasswordSignIn)');
  });

  test("StartupStatus, ErrorBoundary, and RouteErrorBoundary harden busy/reload lockouts and focus preservation", () => {
    const startup = readDashboard("components/StartupStatus.tsx");
    expect(startup).toContain("const RELOAD_RESET_MS = 8_000;");
    expect(startup).toContain("clearResetTimer");
    expect(startup).toContain('aria-busy={reloading() ? "true" : undefined}');
    expect(startup).not.toContain("disabled={offline() || reloading()}");

    const eb = readDashboard("components/ErrorBoundary.tsx");
    expect(eb).toContain('aria-busy={checkingDashboardAsset(props.err) ? "true" : undefined}');
    expect(eb).toContain(
      'aria-disabled={offline() || checkingDashboardAsset(props.err) ? "true" : undefined}',
    );
    expect(eb).not.toContain("disabled={offline() || checkingDashboardAsset(props.err)}");

    const reb = readDashboard("components/RouteErrorBoundary.tsx");
    expect(reb).toContain("restoreFocusOnMount");
    expect(reb).toContain("let pendingRetryFocus = false;");
    expect(reb).toContain("tryAgainRef?.isConnected && !tryAgainRef.disabled ? tryAgainRef");
    expect(reb).toContain("main?.focus({ preventScroll: true });");
  });

  test("LegalView validates supportUrl schemes/credentials and fixes JA 「接続」画面 label", () => {
    const safeSupportUrl = loadSafeSupportUrl();

    expect(safeSupportUrl("https://support.example.com/help")).toBe(
      "https://support.example.com/help",
    );
    expect(safeSupportUrl("mailto:support@example.com")).toBe(
      "mailto:support@example.com",
    );
    expect(safeSupportUrl("javascript:alert(1)")).toBeUndefined();
    expect(safeSupportUrl("data:text/html,<script>alert(1)</script>")).toBeUndefined();
    expect(safeSupportUrl("http://insecure.example.com")).toBeUndefined();
    expect(safeSupportUrl("//evil.example.com/support")).toBeUndefined();
    expect(safeSupportUrl("https://user:pass@example.com/support")).toBeUndefined();
    expect(safeSupportUrl("https://user@example.com/support")).toBeUndefined();
    expect(safeSupportUrl("mailto:")).toBeUndefined();
    expect(safeSupportUrl("   ")).toBeUndefined();
    expect(safeSupportUrl(undefined)).toBeUndefined();

    const src = readDashboard("views/legal/LegalView.tsx");
    expect(src).toContain("「接続」画面");
    expect(src).not.toContain("「接続先」画面");
    expect(src).toContain("const supportHref = () => safeSupportUrl(legal()?.supportUrl);");
  });
});

describe("Wave 15A: Store Edge Flows & A11y", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("tcs-aggregate marks newly initialized servers as pending until fetch settles (no premature Connected state)", async () => {
    const servers: readonly TcsServer[] = [
      { base: "https://store-one.example", isDefault: true },
      { base: "https://store-two.example", isDefault: false },
    ];
    const initial = initTcsState(servers, { sort: "updated", locale: "en" });
    expect(initial.status).toEqual([
      { base: "https://store-one.example", isDefault: true, ok: false, pending: true },
      { base: "https://store-two.example", isDefault: false, ok: false, pending: true },
    ]);

    const listing = {
      id: "demo-app",
      source: { git: "https://github.com/example/demo-app.git", path: "." },
      kind: "worker",
      surface: "service",
      provider: "cloudflare",
      category: "tools",
      suggestedName: "demo-app",
      name: { ja: "Demo", en: "Demo" },
      description: { ja: "Demo app", en: "Demo app" },
      badge: { ja: "b", en: "b" },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    expect(tcsCatalogHealth(initial)).toMatchObject({ failed: [], unavailable: false, partial: false });
    const oneOnline = { ...initial, status: [
      { base: servers[0]!.base, isDefault: true, ok: true },
      initial.status[1]!,
    ] };
    expect(tcsCatalogHealth(oneOnline)).toMatchObject({ failed: [], unavailable: false, partial: false });
    expect(tcsCatalogHealth(oneOnline, servers[1]!.base).unavailable).toBe(false);

    // Pending servers are not treated as failed retries.
    let fetchCalls = 0;
    let resolveSecond!: (res: Response) => void;
    const secondPromise = new Promise<Response>((resolve) => {
      resolveSecond = resolve;
    });
    globalThis.fetch = ((input: string | URL | Request) => {
      fetchCalls += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://store-one.example")) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [listing], nextCursor: null }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return secondPromise;
    }) as typeof fetch;

    const retryNoOp = await retryFailedTcs(initial);
    expect(fetchCalls).toBe(0);
    expect(retryNoOp.status[0]?.pending).toBe(true);

    let progressSnapshot: ReturnType<typeof initTcsState> | undefined;
    const fetchPromise = loadMoreTcs(initial, 5_000, (partial) => {
      if (!progressSnapshot) progressSnapshot = partial;
    });
    // Wait a tick for store-one to settle while store-two is still pending.
    await new Promise((r) => setTimeout(r, 10));
    expect(progressSnapshot).toBeDefined();
    expect(
      progressSnapshot!.status.find((st) => st.base === "https://store-one.example"),
    ).toEqual({ base: "https://store-one.example", isDefault: true, ok: true });
    expect(
      progressSnapshot!.status.find((st) => st.base === "https://store-two.example"),
    ).toEqual({ base: "https://store-two.example", isDefault: false, ok: false, pending: true });

    resolveSecond(
      new Response(JSON.stringify({ items: [], nextCursor: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const settled = await fetchPromise;
    expect(
      settled.status.find((st) => st.base === "https://store-one.example"),
    ).toEqual({ base: "https://store-one.example", isDefault: true, ok: true });
    expect(
      settled.status.find((st) => st.base === "https://store-two.example"),
    ).toEqual({ base: "https://store-two.example", isDefault: false, ok: true });
  });

  test("StoreBrowserStandalone + StoreFallbackDrawer own a single openModalDialog, single In development pill, and stale-chunk recovery", () => {
    const standalone = readDashboard("views/store/StoreBrowserStandalone.tsx");
    const drawer = readDashboard("views/store/StoreFallbackDrawer.tsx");

    // Only one outer FallbackDrawerShell wraps ErrorBoundary + Suspense + StoreFallbackDrawer(managedModal).
    expect(standalone.match(/<FallbackDrawerShell\b/gu)?.length).toBe(1);
    expect(standalone).toContain("<StoreFallbackDrawer");
    expect(standalone).toContain("managedModal");
    expect(drawer).toContain("readonly managedModal?: boolean;");
    expect(drawer).toContain("if (props.managedModal)");
    expect(drawer).toContain('headerRef?.closest<HTMLElement>(\'[role="dialog"]\')?.focus({ preventScroll: true })');

    // Single In development pill on cards (removed duplicate in card header) and in drawer (showInDevelopmentPill = false).
    expect(standalone.match(/data-testid="tcs-in-development"/gu)?.length).toBe(1);
    expect(standalone).toContain("actions={installButton(listing(), true, false)}");

    // Stale deploy chunk recovery inside FallbackDrawerLoadError.
    expect(standalone).toContain("reloadForStaleAsset(props.error)");
    expect(standalone).toContain("reloadDashboard(props.error)");
    expect(standalone).toContain("cancelDashboardRecovery(props.error)");
  });

  test("StoreBrowser hardens local ErrorBoundaries, names Load More loading button, and ignores pending servers in outage states", () => {
    const src = readDashboard("views/store/StoreBrowser.tsx");
    expect(src).toContain("reloadForStaleAsset(error)");
    expect(src).toContain("reloadDashboard(error)");
    expect(src).toContain("cancelDashboardRecovery(error)");
    expect(src).toContain("tcsCatalogHealth(agg(), activeStore())");
    expect(src).toContain('{agg().loading ? s("loadingAnnounce", props.locale) : s("loadMore", props.locale)}');
    expect(src).not.toContain('agg().loading ? "…"');
  });

  test("StoreDisplayOptionsPanel syncs select DOM value, adds noValidate + IME guard + refocus, distinct Remove labels, and pending dot", () => {
    const src = readDashboard("views/store/StoreDisplayOptionsPanel.tsx");
    expect(src).toContain("const [storeSelectEl, setStoreSelectEl] = createSignal<HTMLSelectElement | undefined>(undefined);");
    expect(src).toContain("const [sortSelectEl, setSortSelectEl] = createSignal<HTMLSelectElement | undefined>(undefined);");
    expect(src).toContain('class="tcs-add"\n            noValidate');
    expect(src).toContain('if (e.key === "Enter" && isImeComposing(e)) e.preventDefault();');
    expect(src).toContain("serverInputRef?.focus();");
    expect(src).toContain('aria-label={s("removeAria", props.locale).replace("{store}", base)}');
    expect(src).toContain("st().pending");
    expect(src).toContain('s("checking", props.locale)');
  });

  test("StoreListingDetails keeps reviews <details> mounted on 404/501 and renders unavailable status calmly", () => {
    const src = readDashboard("views/store/StoreListingDetails.tsx");
    expect(src).toContain("const showReviews = () => hasRating() || Boolean(reviews()?.items.length);");
    expect(src).toContain("if (!page && cursor && current)");
    expect(src).toContain('<Show when={reviews() === null && !loading() && !failed()}>');
    expect(src).toContain('<p role="status" class="tcs-product-muted">{labels().unavailable}</p>');
  });
});

describe("Wave 15A: Billing, Account & App Edge Flows", () => {
  test("BillingTab wraps CommercialBillingPanel in ErrorBoundary and passes busy prop to Button", () => {
    const src = readDashboard("views/workspace/tabs/BillingTab.tsx");
    const cloudSrc = readDashboard("views/workspace/tabs/BillingCloudUsageSection.tsx");
    expect(src).toContain("function CommercialBillingLoadError(");
    expect(src).toContain("<ErrorBoundary");
    expect(src).toContain("<CommercialBillingPanel");
    expect(cloudSrc).toContain("busy={reading()}");
    expect(cloudSrc).toContain('busy={providerList() === "retrying"}');
    expect(src).not.toMatch(/<Button[^>]*aria-busy=/su);
    expect(cloudSrc).not.toMatch(/<Button[^>]*aria-busy=/su);
  });

  test("CommercialBillingPanel unlocks auto-recharge uncheck deadlock, locks controls while saving, and makes actionError dismissible", () => {
    const src = readDashboard("components/billing/CommercialBillingPanel.tsx");
    const details = readDashboard("components/billing/CommercialBillingDetails.tsx");
    expect(details).toContain("if (settingsBusy()) return;");
    expect(src).toContain('<Toast tone="error" onDismiss={() => setActionError(undefined)}>');
    expect(details).toContain("(!props.billing.credits.paymentMethodReady &&");
    expect(details).toContain("autoRecharge()?.enabled !== true &&");
    expect(details).toContain("serverAutoRecharge()?.enabled !== true)");
    // Checkbox + all 3 selects lock while settingsBusy().
    expect(details.match(/disabled=\{settingsBusy\(\)\}/gu)?.length).toBeGreaterThanOrEqual(3);
  });

  test("ProfileSection binds Theme select value, keeps Retry mounted during refetch, and cancels sign-out confirm on Escape", () => {
    const src = readDashboard("views/account/sections/ProfileSection.tsx");
    expect(src).toContain("value={themePreference()}");
    expect(src).toContain("const [retryingProfile, setRetryingProfile] = createSignal(false);");
    expect(src).toContain("busy={retryingProfile() || sharedProfile.loading}");
    expect(src).toContain("const profilePending = () =>");
    expect(src).toContain("!retryingProfile()");
    expect(src).toContain('if (event.key === "Escape" && !isImeComposing(event) && !signingOut())');
    expect(src).toContain("cancelSignOutConfirm();");
  });

  test("TakosumiApiKeysCard & NotificationDevicesCard guard IME Enter, preserve focus, separate copy/list/action errors, name buttons distinctly, and support Escape", () => {
    const keys = readDashboard("views/account/components/TakosumiApiKeysCard.tsx");
    expect(keys).toContain("if (event.key === \"Enter\" && isImeComposing(event))");
    expect(keys).toContain("readOnly={busy()}");
    expect(keys).toContain("const [copyError, setCopyError] = createSignal(false);");
    expect(keys).toContain('t("account.apiKeys.copyFailed")');
    expect(keys).toContain("fetchFailedMessage(keys.error, t)");
    expect(keys).toContain('aria-label={`${t("account.apiKeys.revoke")}: ${key.name}`}');
    expect(keys).toContain('aria-label={`${t("account.apiKeys.revokeConfirm")}: ${key.name}`}');
    expect(keys).toContain('event.key === "Escape" &&');
    expect(keys).toContain("cancelRevokeConfirm();");

    const devices = readDashboard("views/account/components/NotificationDevicesCard.tsx");
    expect(devices).toContain('aria-label={`${t("account.devices.remove")}: ${pusher.device_display_name}`}');
    expect(devices).toContain('aria-label={`${t("account.devices.removeConfirm")}: ${pusher.device_display_name}`}');
    expect(devices).toContain('event.key === "Escape" &&');
    expect(devices).toContain("cancelRemoveConfirm();");
  });

  test("AppLinkedSection restores focus on Approve/Decline/Revoke/Retry, AppSettingsSection swaps icon to X, AppLaunch keeps retrying across redirect, AppPhoneSection uses createUniqueId and localized copy", () => {
    const linked = readDashboard("views/app/AppLinkedSection.tsx");
    expect(linked).toContain("const restoreLinkFocus = (options?: {");
    expect(linked).toContain("data-link-key={row.key}");
    expect(linked).toContain("restoreLinkFocus(focusHint);");
    expect(linked).toContain("restoreLinkFocus();");

    const settings = readDashboard("views/app/AppSettingsSection.tsx");
    expect(settings).toContain('import { PlugZap, X } from "lucide-solid";');
    expect(settings).toContain("icon={connecting() === index ? <X size={16} /> : <PlugZap size={16} />}");

    const launch = readDashboard("views/app/AppLaunch.tsx");
    expect(launch).toContain("const POST_NAVIGATE_RESET_MS = 8_000;");
    expect(launch).toContain("let navigating = false;");
    expect(launch).toContain("navigating = true;");
    expect(launch).toContain("schedulePostNavigateReset();");
    expect(launch).toContain("} else if (!navigating) {");
    expect(launch).toContain('window.addEventListener("pageshow", onPageShow)');

    const phone = readDashboard("views/app/AppPhoneSection.tsx");
    expect(phone).toContain("const confirmTitleId = createUniqueId();");
    expect(phone).toContain("aria-labelledby={confirmTitleId}");
    expect(phone).toContain("<p id={confirmTitleId}>");
    expect(phone).not.toContain("app-phone-confirm-title");
    expect(phone).toContain("const rememberClearedMessage = () =>");
    expect(phone).toContain('locale().startsWith("ja")');
  });
});
