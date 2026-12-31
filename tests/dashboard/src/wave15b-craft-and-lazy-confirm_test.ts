/**
 * Cycle 8 Wave 15 Track B regression tests:
 * - Failed-Run 0ms CLS (`C8A2-01`) & mobile ghost alignment (`C8A2-11`)
 * - Real-Browser CSS Craft (`C8A2-02`..`C8A2-11`)
 * - Lazy `ConfirmDialogRenderer` + extracted `ConfirmDialogRenderer.css` + offline chunk-error deadlock safety
 * - `SignInMethodsCard` slimming (`<dl>` replacing `KVList`, lazy `passkey-enrollment.ts`), `C8A2-08`, and `P1-14`
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  cancelConfirmDialog,
  hasPendingConfirm,
  useConfirmDialog,
  useConfirmDialogActions,
} from "../../../dashboard/src/lib/confirm-dialog.ts";
import { ApiError } from "../../../dashboard/src/views/account/lib/http.ts";
import {
  isPasskeyProviderAdvertised as canonicalIsPasskeyProviderAdvertised,
  passkeyCreationSupported as canonicalPasskeyCreationSupported,
} from "../../../dashboard/src/views/account/lib/passkey-enrollment.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const srcRoot = resolve(repoRoot, "dashboard/src");
const readSrc = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");
const transpile = (code: string) =>
  new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(code);

afterEach(() => {
  cancelConfirmDialog();
});

describe("Wave 15B — Lazy ConfirmDialogRenderer, ConfirmDialogRenderer.css, and deadlock safety", () => {
  test("hasPendingConfirm tracks open confirm state across confirm, cancel, and abort", async () => {
    const { confirm } = useConfirmDialog();
    const { handleConfirm } = useConfirmDialogActions();
    expect(hasPendingConfirm()).toBe(false);

    const first = confirm({ title: "Remove", message: "Continue?" });
    expect(hasPendingConfirm()).toBe(true);
    handleConfirm();
    expect(await first).toBe(true);
    expect(hasPendingConfirm()).toBe(false);

    const owner = new AbortController();
    const second = confirm({ title: "Abortable", message: "Wait", signal: owner.signal });
    expect(hasPendingConfirm()).toBe(true);
    owner.abort();
    expect(await second).toBe(false);
    expect(hasPendingConfirm()).toBe(false);
  });

  test("offline/failed lazy ConfirmDialogRenderer load resolves confirm() to false instead of deadlocking, and recovers on retry", async () => {
    // Run under Solid's browser reactive build so confirm-dialog.ts signals,
    // Show, lazy(), and ErrorBoundary share the same reactive runtime.
    const script = `
      import { createEffect, createRoot, ErrorBoundary, lazy, Show, Suspense } from "solid-js";
      import {
        cancelConfirmDialog,
        hasPendingConfirm,
        useConfirmDialog,
        useConfirmDialogActions,
      } from "./src/lib/confirm-dialog.ts";

      const { confirm } = useConfirmDialog();
      const { handleConfirm } = useConfirmDialogActions();

      let shouldFail = true;
      let mounted = 0;
      const FakeLazyDialog = lazy(async () => {
        if (shouldFail) {
          throw new Error("Failed to fetch dynamically imported module: ConfirmDialogRenderer");
        }
        return {
          default: () => {
            mounted += 1;
            return null;
          },
        };
      });

      function evalTree(node) {
        let current = node;
        while (typeof current === "function") current = current();
        if (Array.isArray(current)) current.forEach(evalTree);
      }

      let dispose;
      try {
        createRoot((clean) => {
          dispose = clean;
          const view = Show({
            get when() { return hasPendingConfirm(); },
            get children() {
              return ErrorBoundary({
                fallback: () => {
                  cancelConfirmDialog();
                  return null;
                },
                get children() {
                  return Suspense({
                    get children() {
                      return FakeLazyDialog({});
                    },
                  });
                },
              });
            },
          });
          createEffect(() => {
            evalTree(view);
          });
        });

        const failedResult = confirm({ title: "Delete", message: "Offline test" });
        const failedOutcome = await Promise.race([
          failedResult,
          new Promise((_, rej) => setTimeout(() => rej(new Error("deadlock")), 500)),
        ]);
        if (failedOutcome !== false) throw new Error("expected false on failed chunk, got " + failedOutcome);
        if (hasPendingConfirm() !== false) throw new Error("expected closed after cancel");

        shouldFail = false;
        const recovered = confirm({ title: "Delete", message: "Retry test" });
        if (hasPendingConfirm() !== true) throw new Error("expected open on retry");
        await new Promise((r) => setTimeout(r, 20));
        if (mounted !== 1) throw new Error("expected lazy dialog to mount on retry, got " + mounted);
        handleConfirm();
        const recoveredOutcome = await recovered;
        if (recoveredOutcome !== true) throw new Error("expected true on confirm, got " + recoveredOutcome);
        if (hasPendingConfirm() !== false) throw new Error("expected closed after confirm");
      } finally {
        dispose?.();
        cancelConfirmDialog();
      }
    `;
    const proc = Bun.spawn(
      [process.execPath, "--conditions=browser", "-e", script],
      {
        cwd: resolve(repoRoot, "dashboard"),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ code, stdout, stderr }).toEqual(expect.objectContaining({ code: 0 }));
  });

  test("AppShell lazy-loads ConfirmDialogRenderer behind hasPendingConfirm + ErrorBoundary and vite.config drops modal helpers from shell-tools", () => {
    const appShell = readSrc("views/account/components/shell/AppShell.tsx");
    const renderer = readSrc("components/ConfirmDialogRenderer.tsx");
    const rendererCss = readSrc("components/ConfirmDialogRenderer.css");
    const componentsAppCss = readSrc("styles/components-app.css");
    const viteConfig = readFileSync(resolve(repoRoot, "dashboard/vite.config.ts"), "utf8");

    expect(appShell).not.toMatch(
      /^import\s+\{\s*ConfirmDialogRenderer\s*\}\s+from\s+/mu,
    );
    expect(appShell).toContain(
      'routeModule(() => import("../../../../components/ConfirmDialogRenderer.tsx"))',
    );
    expect(appShell).toContain("<Show when={hasPendingConfirm()}>");
    expect(appShell).toContain("cancelConfirmDialog();");

    expect(renderer).toContain('import "./ConfirmDialogRenderer.css";');
    expect(renderer).toContain("export default ConfirmDialogRenderer;");

    expect(componentsAppCss).not.toContain(".tg-confirm-");
    expect(rendererCss).toContain(".tg-confirm-overlay {");
    expect(rendererCss).toMatch(
      /@media \(max-width:\s*640px\)\s*\{[^@]*\.tg-confirm-actions\s*\{[^}]*width:\s*100%;[^}]*\}[^@]*\.tg-confirm-actions \.tg-btn\s*\{[^}]*width:\s*100%;/u,
    );

    const shellToolsBlock = viteConfig.slice(
      viteConfig.indexOf('name: "shell-tools"'),
      viteConfig.indexOf('name: "controls"'),
    );
    expect(shellToolsBlock).not.toContain("modal-dialog");
    expect(shellToolsBlock).not.toContain("modal-inert");
  });
});

describe("Wave 15B — Failed-Run 0ms CLS (C8A2-01) and Mobile Rhythm (C8A2-11)", () => {
  test("RunView reserves 1-line subtitle while capsule loads, reserves 21rem for failed diagnostics on demand, and aligns mobile back action", () => {
    const runView = readSrc("views/runs/RunView.tsx");
    const waveACss = readSrc("styles/wave-a.css");

    // Shift A: 1-line subtitle slot reserved with aria-hidden nbsp while capsule loads.
    expect(runView).toContain("capsuleId() && capsule.loading");
    expect(runView).toContain('<span aria-hidden="true">{"\\u00A0"}</span>');

    // Only a requested or required diagnostic panel may hold the route shell.
    // The failed panel still reserves its height when the user opens it.
    expect(runView).toMatch(
      /const diagnosticsChunkNeeded = createMemo\(\s*\(\) => diagnosticsOpen\(\) \|\| connectionVerificationRequired\(\),?\s*\);/u,
    );
    expect(runView).toContain("if (!diagnosticsChunkNeeded() || diagnosticsChunkSettled()) return;");
    expect(runView).toContain("void RunDiagnosticsSection.preload().finally(");
    expect(runView).toContain("diagnosticsChunkNeeded() &&");
    expect(runView.match(/r\(\)\.status === "failed"\s*\?\s*"wa-diags-loading wa-diags-loading-open"\s*:\s*"wa-diags-loading"/gu)?.length).toBe(3);
    expect(waveACss).toMatch(/\.wa-diags-loading-open\s*\{\s*min-height:\s*21rem;\s*\}/u);

    // C8A2-11: mobile ghost back buttons align flush on the left rail.
    expect(runView.match(/class="wa-page-back"/gu)?.length).toBe(3);
    expect(waveACss).toMatch(
      /@media \(max-width:\s*640px\)\s*\{[^@]*\.tg-page-actions \.tg-btn\.wa-page-back\s*\{[^}]*padding-inline:\s*0 var\(--tg-s-2\);[^}]*justify-content:\s*flex-start;/u,
    );
  });
});

describe("Wave 15B — SignInMethodsCard Slimming, C8A2-08, and P1-14", () => {
  test("replaces KVList with semantic .tg-settings-group <dl>, lazy-loads passkey-enrollment and SignInPasswordForm, fixes proof hint + noValidate + IME + readOnly + GET error separation", () => {
    const card = readSrc("views/account/components/SignInMethodsCard.tsx");
    const passwordForm = readSrc("views/account/components/SignInPasswordForm.tsx");

    expect(card).not.toContain("KVList");
    expect(card).toContain('<dl class="tg-settings-group acct-identity"');
    expect(card).toContain('<dt class="tg-settings-label">{t("password.username")}</dt>');
    expect(card).toContain('<dd class="tg-settings-value">{username()}</dd>');

    // Lazy passkey-enrollment via routeModule with zero eager static import.
    expect(card).not.toMatch(/^import\s+[\s\S]*?from\s+"\.\.\/lib\/passkey-enrollment\.ts"/mu);
    expect(card).toContain('routeModule(\n  () => import("../lib/passkey-enrollment.ts"),\n)');
    expect(card).toContain("onPointerEnter={preloadPasskeyEnrollment}");
    expect(card).toContain("onFocus={preloadPasskeyEnrollment}");
    expect(card).toContain("onTouchStart={preloadPasskeyEnrollment}");

    // C8A2-08: proof hint uses .tg-field-hint with aria-describedby and form uses noValidate (extracted into lazy SignInPasswordForm).
    expect(passwordForm).toContain("noValidate");
    expect(passwordForm).toContain('<p class="tg-field-hint" id={proofHintId}>');
    expect(passwordForm).toContain("aria-describedby={proofHintId}");
    expect(card + passwordForm).not.toContain('<p class="muted">{t("password.methods.proofHint")}');

    // P1-14: IME Enter guard, Escape with focus restore, readOnly inputs, GET vs mutation error split, distinct Retry aria-labels.
    expect(passwordForm).toContain('import { isImeComposing } from "../../../lib/ime.ts";');
    expect(passwordForm).toContain('if (event.key === "Enter" && isImeComposing(event))');
    expect(passwordForm).toContain('event.key === "Escape"');
    expect(passwordForm.match(/readOnly=\{props\.busy\}/gu)?.length).toBe(4);
    expect(card + passwordForm).not.toMatch(/<Input\b[^>]*\bdisabled=/u);
    expect(card).toContain("t(methodsReadErrorKey(methods.error))");
    expect(card).not.toContain("t(passwordErrorKey(methods.error))");
    expect(card).toContain('aria-label={`${t("common.retry")}: ${t("password.methods.title")}`}');
    expect(card).toContain('aria-label={`${t("common.retry")}: ${t("account.passkey.title")}`}');
  });

  test("inline passkey capability/advertisement helpers keep 100% parity with passkey-enrollment.ts and methodsReadErrorKey never returns form-mutation copy", () => {
    const card = readSrc("views/account/components/SignInMethodsCard.tsx");
    const helperStart = card.indexOf("function passkeyCreationSupported(");
    const helperEnd = card.indexOf("export default function SignInMethodsCard(");
    const slice = card.slice(helperStart, helperEnd);
    const { passkeyCreationSupported, isPasskeyProviderAdvertised, methodsReadErrorKey } =
      new Function(
        "ApiError",
        "apiFetch",
        "AUTH_PROVIDERS",
        `${transpile(slice)}\nreturn { passkeyCreationSupported, isPasskeyProviderAdvertised, methodsReadErrorKey };`,
      )(ApiError, () => Promise.resolve(undefined), "/api/v1/auth/providers") as {
        passkeyCreationSupported: typeof canonicalPasskeyCreationSupported;
        isPasskeyProviderAdvertised: typeof canonicalIsPasskeyProviderAdvertised;
        methodsReadErrorKey: (error: unknown) => string;
      };

    const scopes = [
      {
        isSecureContext: true,
        PublicKeyCredential: class {},
        navigator: { credentials: { create: () => Promise.resolve(null) } },
      },
      {
        isSecureContext: false,
        PublicKeyCredential: class {},
        navigator: { credentials: { create: () => Promise.resolve(null) } },
      },
      {
        isSecureContext: true,
        PublicKeyCredential: undefined,
        navigator: { credentials: { create: () => Promise.resolve(null) } },
      },
      {
        isSecureContext: true,
        PublicKeyCredential: class {},
        navigator: { credentials: {} },
      },
    ] as unknown as Array<typeof globalThis>;
    for (const scope of scopes) {
      expect(passkeyCreationSupported(scope)).toBe(canonicalPasskeyCreationSupported(scope));
    }

    const providerPayloads = [
      undefined,
      { providers: [] },
      { providers: [{ id: "passkey", enabled: true, label: "Passkey", protocol: "webauthn" }] },
      { providers: [{ id: "passkey", enabled: true, label: "Passkey", protocol: " WebAuthn " }] },
      { providers: [{ id: "passkey", enabled: false, label: "Passkey", protocol: "webauthn" }] },
      { providers: [{ id: "passkey", enabled: true, label: "Passkey", protocol: "oauth2" }] },
      { providers: [{ id: "google", enabled: true, label: "Google", protocol: "oidc" }] },
    ];
    for (const payload of providerPayloads) {
      expect(isPasskeyProviderAdvertised(payload)).toBe(
        canonicalIsPasskeyProviderAdvertised(payload),
      );
    }

    // GET error mapping distinguishes read errors from mutation copy.
    expect(methodsReadErrorKey(new ApiError(401, "unauth", "Unauthorized"))).toBe(
      "account.passkey.session",
    );
    expect(methodsReadErrorKey(new ApiError(403, "forbidden", "Forbidden"))).toBe(
      "account.passkey.session",
    );
    expect(methodsReadErrorKey(new ApiError(429, "rate", "Too many"))).toBe(
      "password.error.rateLimited",
    );
    expect(methodsReadErrorKey(new ApiError(503, "down", "Unavailable"))).toBe(
      "password.error.unavailable",
    );
    expect(methodsReadErrorKey(new ApiError(500, "err", "Server error"))).toBe(
      "common.fetchFailedGeneric",
    );
    expect(methodsReadErrorKey(new Error("network failed"))).toBe("common.fetchFailedGeneric");
  });
});

describe("Wave 15B — Real-Browser CSS Craft (C8A2-02..C8A2-11) & Token Integrity", () => {
  test("verifies all C8A2-02..C8A2-11 stylesheet rules and tokens", () => {
    const installViewCss = readSrc("views/new/install-view.css");
    const storeBrowserCss = readSrc("views/store/StoreBrowser.css");
    const storeOptionsCss = readSrc("views/store/StoreDisplayOptionsPanel.css");
    const appPhoneCss = readSrc("views/app/app-phone.css");
    const signInCss = readSrc("styles/sign-in.css");
    const componentsAppCss = readSrc("styles/components-app.css");
    const componentsCss = readSrc("styles/components.css");
    const waveCCss = readSrc("styles/wave-c.css");
    const waveACss = readSrc("styles/wave-a.css");
    const commercialBillingPanelCss = readSrc("components/billing/CommercialBillingPanel.css");
    const commercialBillingDetailsCss = readSrc("components/billing/CommercialBillingDetails.css");
    const apiKeysCss = readSrc("styles/api-keys.css");
    const accountSubpagesCss = readSrc("styles/account-subpages.css");
    const appPagePanesCss = readSrc("views/app/app-page-panes.css");
    const legalCss = readSrc("styles/legal.css");
    const confirmDialogCss = readSrc("components/ConfirmDialogRenderer.css");
    const tokensCss = readSrc("styles/tokens.css");

    // C8A2-02: install meta strip mobile shrink + break-word/hyphens; desktop untouched.
    expect(installViewCss).toContain("flex: 1 0 6.5rem;");
    expect(installViewCss).toMatch(/\.iv-meta-strip-item dd\s*\{[^}]*overflow-wrap:\s*break-word;[^}]*hyphens:\s*auto;/u);
    expect(installViewCss).toMatch(/@media \(max-width:\s*39\.99rem\)\s*\{[^@]*\.iv-meta-strip-item\s*\{\s*flex:\s*1 1 0;\s*min-width:\s*0;/u);

    // C8A2-03: Store partial Retry button, placeholder-shown search padding, 44px .tcs-add input, <=480px server wrap.
    expect(storeBrowserCss).toMatch(/\.tcs-partial \.tcs-btn\s*\{[^}]*flex:\s*none;[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;[^}]*white-space:\s*nowrap;/u);
    expect(storeBrowserCss).toMatch(/@media \(max-width:\s*420px\)\s*\{[^@]*\.tcs-partial\s*\{\s*flex-wrap:\s*wrap;/u);
    expect(storeBrowserCss).toMatch(/\.tcs-search input:placeholder-shown[\s\S]*?padding-inline-end:\s*var\(--tg-s-3,\s*12px\);/u);
    expect(storeOptionsCss).toMatch(/@media \(max-width:\s*480px\)\s*\{[^@]*\.tcs-servers li\s*\{[^}]*flex-wrap:\s*wrap;/u);
    expect(storeOptionsCss).toMatch(/@media \(pointer: coarse\), \(max-width: 640px\)\s*\{[^@]*\.tcs-add input\s*\{\s*min-height:\s*44px;/u);

    // C8A2-04 & C8A2-10: 44px targets on phone checkbox, sign-in support, tablet/mobile checkbox, em-scaled checkbox input.
    expect(appPhoneCss).toMatch(/\.ap-phone-check\s*\{[^}]*min-height:\s*var\(--tg-control-height\);/u);
    expect(signInCss).toMatch(/\.sign-in-support a\.link\s*\{[^}]*display:\s*inline-flex;[^}]*min-height:\s*var\(--tg-control-height\);/u);
    expect(componentsAppCss).toMatch(/\.tg-checkbox input\s*\{[^}]*font-size:\s*inherit;[^}]*width:\s*1\.1em;[^}]*height:\s*1\.1em;[^}]*min-width:\s*16px;[^}]*min-height:\s*16px;[^}]*margin-top:\s*0\.15em;/u);
    expect(componentsAppCss).toMatch(/@media \(pointer: coarse\), \(any-pointer: coarse\), \(max-width: 768px\)/u);

    // C8A2-05: mobile wrapped button breathing room + short landscape guard.
    expect(componentsCss).toMatch(/@media \(max-width:\s*640px\)\s*\{[^@]*line-height:\s*1\.35;[^@]*\.tg-btn:not\(\.tg-btn-sm\)\s*\{\s*padding-block:\s*var\(--tg-s-2\);/u);
    expect(componentsCss).toMatch(/@media \(max-width:\s*640px\) and \(max-height:\s*420px\)/u);

    // C8A2-06: JA-scoped optical hanging punctuation for leading 「.
    expect(waveCCss).toMatch(/\.wc-notif-title:lang\(ja\)\s*\{\s*font-feature-settings:\s*"palt",\s*"ss01",\s*"ss02";\s*hanging-punctuation:\s*first;/u);
    expect(waveACss).toMatch(/\.av-run-summary-line:lang\(ja\)\s*\{\s*font-feature-settings:\s*"palt",\s*"ss01",\s*"ss02";\s*hanging-punctuation:\s*first;/u);

    // C8A2-07: billing top-up grid, em-based form grid stacking + align-items: end, mobile table scroll + nowrap action, aligned card header icon.
    expect(commercialBillingPanelCss).toContain("minmax(min(100%, 14rem), 1fr)");
    expect(installViewCss).toMatch(/\.iv-meta-strip-item\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/u);
    expect(commercialBillingPanelCss).toMatch(/\.wb-billing-form-grid\s*\{[^}]*repeat\(auto-fit,\s*minmax\(min\(100%,\s*15rem\),\s*1fr\)\);[^}]*align-items:\s*end;/u);
    expect(commercialBillingDetailsCss).toContain("@media (max-width: 48em)");
    expect(commercialBillingDetailsCss).toMatch(/\.wb-billing-table \.tg-table :is\(\.tg-btn, a\),\s*\.wb-billing-table \.tg-table td:last-child\s*\{\s*white-space:\s*nowrap;/u);
    expect(commercialBillingPanelCss).toMatch(/\.wb-billing-add \.tg-card-header\s*\{[^}]*flex-direction:\s*row-reverse;[^}]*align-items:\s*center;/u);

    // C8A2-09 & C8A2-11: API key wrap + mobile ghost border affordance, settings ghost Reset rail alignment, legal header divider.
    expect(apiKeysCss).toMatch(/\.wc-api-key-created code\s*\{[^}]*white-space:\s*pre-wrap;[^}]*word-break:\s*break-all;/u);
    expect(accountSubpagesCss).toMatch(/\.acct-account \.acct-row-actions > \.tg-btn-ghost[\s\S]*?border-color:\s*var\(--tg-line-strong\);/u);
    expect(appPagePanesCss).toMatch(/\.ap-variable-row > \.tg-btn-ghost\s*\{[^}]*padding-inline:\s*0 var\(--tg-s-3\);[^}]*justify-content:\s*flex-start;/u);
    expect(legalCss).toMatch(/@media \(max-width:\s*640px\)\s*\{[^@]*\.legal-header\s*\{[^}]*border-bottom:\s*1px solid var\(--tg-line\);/u);

    // Every --tg-* token used in our new/modified CSS files must exist in tokens.css.
    const cssFiles = [confirmDialogCss, waveACss, waveCCss, signInCss, apiKeysCss, accountSubpagesCss, commercialBillingDetailsCss, legalCss, appPhoneCss, appPagePanesCss];
    for (const css of cssFiles) {
      for (const match of css.matchAll(/var\((--tg-[a-z0-9-]+)\)/gu)) {
        const token = match[1]!;
        expect(tokensCss, `missing token ${token}`).toContain(`${token}:`);
      }
    }
  });
});
