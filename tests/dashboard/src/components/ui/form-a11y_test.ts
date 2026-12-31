import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) =>
  readFileSync(resolve(here, "../../../../../dashboard/src", rel), "utf8");

const formSource = read("components/ui/Form.tsx");
const spinnerSource = read("components/ui/Spinner.tsx");
const componentsCss = read("styles/components.css");
const componentsAppCss = read("styles/components-app.css");
const connectionsViewsCss = read("styles/connections-views.css");
const passwordAuthCss = read("styles/password-auth.css");
const appPageCss = read("views/app/app-page.css");
const appPagePanesCss = read("views/app/app-page-panes.css");
const installAppChromeCss = read("views/new/install-app-chrome.css");
const installViewCss = read("views/new/install-view.css");
const installSheetCss = read("views/new/install-sheet.css");
const accountViewSource = read("views/account/AccountView.tsx");
const appListSource = read("views/apps/AppListView.tsx");
const profileSource = read("views/account/sections/ProfileSection.tsx");
const versionSource = read("views/app/AppVersionSection.tsx");
const phoneSource = read("views/app/AppPhoneSection.tsx");

describe("dashboard form, spinner, title, and touch-target accessibility", () => {
  test("FormField links hints via aria-describedby without clobbering caller tokens", () => {
    expect(formSource).toContain("const hintId = createUniqueId();");
    expect(formSource).toContain('<span class="tg-field-hint" id={hintId}>');
    expect(formSource).toContain("const owned = new Set([hintId, errorId]);");
    expect(formSource).toContain("if (props.error) existing.push(errorId);");
    expect(formSource).toContain("else if (props.hint) existing.push(hintId);");
  });

  test("Form primitives guarantee an id when neither id nor name is supplied", () => {
    expect(formSource.match(/const resolvedId = \(\) => local\.id \?\? \(rest\.name \? undefined : fallbackId\);/gu))
      .toHaveLength(4);
    expect(appListSource).toContain('name="homeSearch"');
    expect(profileSource).toContain('name="language"');
    expect(profileSource).toContain('name="theme"');
    expect(versionSource).toContain('name="autoUpdate"');
    expect(versionSource).toContain('name="versionRef"');
    expect(phoneSource).toContain('name="rememberOpenChoice"');
  });

  test("Spinner hides its decorative SVG and supports decorative mode inside status regions", () => {
    expect(spinnerSource).toContain("decorative?: boolean;");
    expect(spinnerSource).toContain('<Loader2 size={props.size ?? 18} aria-hidden="true" />');
    expect(spinnerSource).toContain('aria-hidden={props.decorative ? "true" : undefined}');
  });

  test("Account sections update the browser document title", () => {
    expect(accountViewSource).toMatch(/createEffect\(\(\) => \{\s*setDocumentTitle\(titleFor\(current\(\)\)\);/u);
    expect(accountViewSource).toMatch(/<h1\b[^>]*>\{titleFor\(current\(\)\)\}<\/h1>/u);
  });

  test("mobile touch targets stay at least 44px on wordmark, history detail, and git example links", () => {
    expect(componentsAppCss).toContain("a.wordmark {\n  min-height: var(--tg-control-height);\n}");
    expect(appPagePanesCss).toMatch(/\.ap-history-link\s*\{[^}]*min-height:\s*44px;/u);
    expect(installAppChromeCss).toMatch(/\.iv-git-example a\s*\{[^}]*min-height:\s*44px;/u);
    expect(installViewCss).toMatch(/\.iv-app-detail\s+p\.iv-app-badge\s*\{[^}]*max-width:\s*100%;/u);
  });

  test("Wave 2 ergonomics: Home empty search recovery, RunView title & diagnostic copy, API key focus handoff, WorkspaceSwitcher retry target", () => {
    const runViewSource = read("views/runs/RunView.tsx");
    const apiKeysSource = read("views/account/components/TakosumiApiKeysCard.tsx");
    const shellCss = read("styles/shell.css");
    expect(appListSource).toContain('class="av-search-empty-wrap"');
    expect(appListSource).toContain('t("apps.showAllApps")');
    expect(appListSource).toContain("!isImeComposing(event)");
    expect(runViewSource).toContain("function DiagnosticPre(");
    expect(runViewSource).toContain('class="wa-pre-copy"');
    expect(runViewSource).toContain('parts.join(" · ")');
    expect(apiKeysSource).toContain("if (nameInputRef?.isConnected) nameInputRef.focus();");
    expect(apiKeysSource).toContain("requestAnimationFrame(() => createTriggerRef?.focus())");
    expect(shellCss).toMatch(/\.workspace-switcher-retry\s*\{[^}]*min-height:\s*36px;/u);
    expect(shellCss).toContain(":where(.app-shell) a:where(:not(.tg-btn, .skip-link))");
  });

  test("Wave 3: skip link contrast, IME-safe Enter/Escape, sign-in targets, callback failure, page-level empty states, touch targets", () => {
    const shellCss = read("styles/shell.css");
    const authPanelCss = read("styles/auth-panel.css");
    const signInCss = read("styles/sign-in.css");
    const legalCss = read("styles/legal.css");
    const baseCss = read("styles/base.css");
    const accountViewsCss = read("styles/account-views.css");
    const storeBrowserCss = read("views/store/StoreBrowser.css");
    const installSheetSource = read("views/new/InstallSheet.tsx");
    const modalDialogSource = read("lib/modal-dialog.ts");
    const userMenuSource = read("views/account/components/auth/UserMenu.tsx");
    const appUiSource = read("views/app/app-ui.tsx");
    const signInSource = read("views/auth/SignInView.tsx");
    const standaloneSignInSource = read("views/auth/StandaloneSignInMethods.tsx");
    const callbackSource = read("views/auth/SignInCallbackView.tsx");
    const billingTabSource = read("views/workspace/tabs/BillingTab.tsx");
    const emptyStateSource = read("components/ui/EmptyState.tsx");
    const appManageSource = read("views/app/AppManagePage.tsx");
    const routeErrorBoundarySource = read("components/RouteErrorBoundary.tsx");
    const legalViewSource = read("views/legal/LegalView.tsx");

    // The shell link reset must not repaint the skip link's white label.
    expect(shellCss).not.toMatch(/\.app-shell a:not\(\.tg-btn\)\s*[{:]/u);
    expect(shellCss).toMatch(/\.skip-link\s*\{[^}]*color:\s*var\(--tg-accent-fg\);/u);

    // Enter/Escape that belongs to an IME conversion is left alone.
    // Settings, version, and app name share the same composition guard.
    expect(installSheetSource).toMatch(/event\.key === "Enter" && !\(event\.currentTarget instanceof HTMLTextAreaElement\) &&\s*!composing && !isImeComposing\(event\)/u);
    for (const handlers of ["events", "versionEvents", "nameEvents"]) {
      expect(installSheetSource).toContain("const " + handlers + " = fieldEvents(");
      expect(installSheetSource).toContain("{..." + handlers + "}");
    }
    expect(installSheetSource).not.toMatch(/event\.key === "Enter"\)/u);
    expect(modalDialogSource).toContain("if (isImeComposing(event)) return;");
    expect(userMenuSource).toContain('e.key === "Escape" && !isImeComposing(e)');
    expect(appUiSource).toMatch(/if \(isImeComposing\(event\) \|\| !open\(\)\) return;\s*if \(event.key === "Escape"\)/u);

    // First-run sign-in controls reach 44px on touch, decorative arrows are
    // hidden from AT, and long JA titles wrap cleanly.
    expect(signInCss).toMatch(/@media \(pointer: coarse\), \(max-width: 640px\)\s*\{[^@]*\.auth-theme-btn\s*\{\s*width:\s*44px;\s*height:\s*44px;/u);
    expect(signInCss).toMatch(/@media \(pointer: coarse\), \(max-width: 640px\)\s*\{[^@]*\.sign-in-retry\s*\{\s*min-height:\s*var\(--tg-control-height\);/u);
    expect(authPanelCss).toMatch(/\.sign-in-title\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
    expect(
      (signInSource.match(/class="sign-in-arrow"[\s\S]*?aria-hidden="true"/gu)?.length ?? 0) +
        (standaloneSignInSource.match(/class="sign-in-arrow"[\s\S]*?aria-hidden="true"/gu)?.length ?? 0),
    ).toBe(3);

    // The OAuth callback failure is a landmark with its own tab title, and
    // no dashboard view renders the legacy `.btn btn-secondary` class.
    expect(callbackSource).toContain('if (error()) setDocumentTitle(t("auth.failed"));');
    expect(callbackSource).toContain('<main class="auth-page">');
    expect(signInSource).toContain('<main class="auth-page">');
    expect(signInSource).not.toContain('class="btn btn-secondary"');
    expect(callbackSource).not.toContain('class="btn btn-secondary"');
    expect(billingTabSource).not.toContain('class="btn btn-secondary"');
    expect(billingTabSource).toContain('class="tg-btn tg-btn-secondary"');

    // Page-level empty/error states still provide one h1 and an accurate title.
    expect(emptyStateSource).toContain('props.headingLevel === 1 ? "h1" : "h2"');
    expect(appManageSource.match(/headingLevel=\{1\}/gu)?.length).toBe(2);
    expect(appManageSource).toContain('notFound() ? t("app.notFound") : t("app.loadFailedTitle")');
    expect(routeErrorBoundarySource).toContain("headingLevel={1}");
    expect(appListSource).toContain('<h1 id={titleId} tabindex="-1">{t(managing() ? "apps.chooseToManage" : "apps.sectionYours")}</h1>');

    // Legal navigation announces the current page and mobile touch targets
    // meet 44px across Legal, Store, Account tips, checkboxes, and toasts.
    expect(legalViewSource).toContain('aria-current={page() === key ? "page" : undefined}');
    expect(legalCss).toMatch(/@media \(pointer: coarse\), \(max-width: 640px\)\s*\{[^}]*\.legal-brand,/u);
    expect(storeBrowserCss).toMatch(/@media \(pointer: coarse\), \(max-width: 640px\)\s*\{[^}]*\.tcs-btn,[\s\S]*?min-height:\s*44px;/u);
    const accountSubpagesCss = read("styles/account-subpages.css");
    expect(accountSubpagesCss).toMatch(/\.tg-settings-tip > summary\s*\{[^}]*min-width:\s*var\(--tg-control-height\);/u);
    expect(componentsAppCss).toMatch(/@media \(pointer: coarse\), \(any-pointer: coarse\), \(max-width: 768px\)\s*\{[^@]*\.tg-checkbox\s*\{\s*min-height:\s*var\(--tg-control-height\);/u);
    expect(componentsAppCss).toMatch(/@media \(pointer: coarse\), \(max-width: 640px\)\s*\{[^@]*\.tg-toast-dismiss\s*\{\s*min-width:\s*var\(--tg-control-height\);\s*min-height:\s*var\(--tg-control-height\);/u);
  });

  test("Wave 4: inline confirm focus/labels, empty-state cancel, nested main guard, reactive notifications ack, shared IME helper, touch targets, and CSS tokens", () => {
    const apiKeysSource = read("views/account/components/TakosumiApiKeysCard.tsx");
    const devicesSource = read("views/account/components/NotificationDevicesCard.tsx");
    const connectionsTabSource = read("views/workspace/tabs/ConnectionsTab.tsx");
    const pageSource = read("views/account/components/auth/Page.tsx");
    const authGuardSource = read("views/account/components/auth/AuthGuard.tsx");
    const storeBrowserSource = read("views/store/StoreBrowser.tsx");
    const notificationsLibSource = read("lib/notifications.ts");
    const notificationsViewSource = read("views/notifications/NotificationsView.tsx");
    const baseCss = read("styles/base.css");
    const waveBCss = read("styles/wave-b.css");
    const accountUsageCss = read("views/workspace/tabs/account-usage.css");
    const waveCCss = read("styles/wave-c.css");
    const appViewsCss = read("styles/app-views.css");

    // Inline confirms hand focus to Cancel on open, restore to trigger on
    // cancel, disable Cancel and sibling triggers while busy, restore focus
    // after confirm completes, and give role="group" an aria-label.
    expect(apiKeysSource).toContain("requestAnimationFrame(() => cancelRevokeRef?.focus())");
    expect(apiKeysSource).toContain("requestAnimationFrame(() => revokeTriggerRef?.focus())");
    expect(apiKeysSource).toContain('aria-label={`${t("account.apiKeys.revoke")}: ${key.name}`}');
    expect(apiKeysSource.match(/disabled=\{busy\(\)\}/gu)?.length).toBeGreaterThanOrEqual(2);
    expect(apiKeysSource).toContain("createTriggerRef?.isConnected");
    expect(devicesSource).toContain("requestAnimationFrame(() => cancelRemoveRef?.focus())");
    expect(devicesSource).toContain("requestAnimationFrame(() => removeTriggerRef?.focus())");
    expect(devicesSource).toContain('aria-label={`${t("account.devices.remove")}: ${pusher.device_display_name}`}');
    expect(devicesSource.match(/disabled=\{busy\(\)\}/gu)?.length).toBeGreaterThanOrEqual(2);
    expect(devicesSource).toContain('(nextTrigger ?? document.getElementById("main"))?.focus()');

    // Empty-state connection creation can be closed back to EmptyState.
    expect(connectionsTabSource).toContain("!props.embedded || hasProviderConnections()");

    // AuthGuard inside Page.tsx renders <div> instead of nested <main>.
    expect(pageSource).toContain("<AuthGuard insideMain>");
    expect(authGuardSource).toContain('props.insideMain ? (\n              <div class="auth-page">{panel}</div>');

    // Remaining IME checks use the shared isImeComposing helper.
    expect(appListSource).toContain("isImeComposing(event)");
    expect(appListSource).not.toContain("keyCode !== 229");
    expect(storeBrowserSource.match(/!isImeComposing\(e\)/gu)?.length).toBe(3);
    expect(storeBrowserSource).not.toContain("keyCode !== 229");

    // Notifications page reacts to mark-all-read and preserves focus + SR announcement.
    expect(notificationsLibSource).toContain("void acknowledgedVersion();");
    expect(notificationsLibSource).toContain("setAcknowledgedVersion((n) => n + 1);");
    expect(notificationsViewSource).toContain('t("notif.attention", { n: 0 })');
    expect(notificationsViewSource).toContain('document.getElementById("main")?.focus()');

    // Disclosure summaries and skip link reach 44px on touch; undefined tokens are fixed.
    const shellCss = read("styles/shell.css");
    expect(shellCss).toMatch(/\.skip-link\s*\{[^}]*min-height:\s*var\(--tg-control-height\);/u);
    expect(waveBCss).toMatch(/@media \(pointer: coarse\), \(max-width: 640px\)\s*\{[^}]*\.wb-disclosure > summary,\s*\.wb-inline-details > summary\s*\{\s*min-width:\s*var\(--tg-control-height\);\s*min-height:\s*var\(--tg-control-height\);/u);
    const commercialBillingCss = read("components/billing/CommercialBillingPanel.css");
    expect(connectionsViewsCss).toMatch(/@media \(pointer: coarse\), \(max-width: 640px\)\s*\{[^}]*\.wc-conn-test-detail > summary\s*\{\s*min-width:\s*var\(--tg-control-height\);\s*min-height:\s*var\(--tg-control-height\);/u);
    expect(waveBCss).not.toContain("var(--tg-bg-elevated)");
    expect(accountUsageCss).not.toContain("var(--tg-bg-elevated)");
    expect(commercialBillingCss).not.toContain("var(--tg-bg-elevated)");
    expect(commercialBillingCss).toContain(".wb-billing-amount.tg-btn-primary span");
    expect(appViewsCss).not.toContain("var(--tg-fs-md)");
  });

  test("Wave 1 shell CSS specificity, standalone panel width, and Japanese copy reflow", () => {
    const shellCss = read("styles/shell.css");
    const authPanelCss = read("styles/auth-panel.css");
    expect(shellCss).toContain(":where(.app-shell) a:where(:not(.tg-btn, .skip-link))");
    expect(shellCss).toContain(":where(.app-shell) a:where(:not(.tg-btn, .skip-link)):hover");
    expect(shellCss).not.toMatch(/(?<!:where\()\.app-shell a:not\(\.tg-btn, \.skip-link\)/u);
    expect(authPanelCss).toMatch(/\.sign-in-panel\s*\{[^}]*max-width:\s*26rem;/u);
    expect(authPanelCss).not.toMatch(/\.sign-in-panel\s*\{[^}]*max-width:\s*none;/u);
    expect(authPanelCss).toMatch(
      /\.sign-in-sub\s*\{[^}]*overflow-wrap:\s*anywhere;\s*word-break:\s*auto-phrase;/u,
    );
    expect(authPanelCss).not.toContain(".sign-in-preview-note");
    const confirmDialogCss = read("components/ConfirmDialogRenderer.css");
    expect(confirmDialogCss).toMatch(/\.tg-confirm-actions\s*\{[^}]*flex-wrap:\s*wrap;/u);
  });

  test("Wave 4 shared CSS: page title wrap, toast body gap, notification title clipping & touch target, home search wrap, and narrow connection badges", () => {
    const waveCCss = read("styles/wave-c.css");
    const appViewsCss = read("styles/app-views.css");

    // PageHeader titles/subtitles wrap unbroken IDs instead of overflowing horizontally.
    expect(componentsAppCss).toMatch(/\.tg-page-title\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
    expect(componentsAppCss).toMatch(/\.tg-page-subtitle\s*\{[^}]*overflow-wrap:\s*anywhere;/u);

    // Toast body separates text and inline action buttons with flex-wrap + gap.
    expect(componentsAppCss).toMatch(
      /\.tg-toast-body\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*align-items:\s*center;[^}]*gap:\s*var\(--tg-s-2\)\s+var\(--tg-s-3\);/u,
    );

    // Notification titles wrap unbroken text inside the card and reach 44px on coarse pointers.
    expect(waveCCss).toMatch(
      /\.wc-notif-title\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*anywhere;/u,
    );
    expect(waveCCss).toMatch(
      /\.wc-notif-title a\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*anywhere;/u,
    );
    expect(waveCCss).toMatch(
      /@media \(pointer: coarse\), \(max-width: 640px\)\s*\{\s*\.wc-notif-title a\s*\{\s*display:\s*inline-flex;\s*align-items:\s*center;\s*min-height:\s*44px;/u,
    );

    // Home tools wrap transfer notice without crushing search on 320px/200% zoom,
    // and reserve trailing clear-button padding only when the clear button renders.
    expect(appViewsCss).toMatch(/\.av-home-tools\s*\{[^}]*flex-wrap:\s*wrap;/u);
    expect(appViewsCss).toMatch(/\.av-home-search\s*\{[^}]*flex:\s*1 1 min\(11rem,\s*100%\);/u);
    expect(appViewsCss).toMatch(/\.av-home-search:has\(button\)\s+input\s*\{\s*padding-inline-end:\s*var\(--tg-s-7\);/u);

    // Narrow connection rows drop summary badges onto their own flex-wrap row
    // so short expiry/status pills avoid mid-word breaks while staying within card width.
    expect(connectionsViewsCss).toMatch(
      /@media \(max-width:\s*420px\)\s*\{[^@]*\.conn-details > summary\.tg-settings-row\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+16px;/u,
    );
    expect(connectionsViewsCss).toMatch(
      /@media \(max-width:\s*420px\)\s*\{[^@]*\.conn-details > summary \.conn-summary-badges\s*\{[^}]*grid-column:\s*1;[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;/u,
    );
  });

  test("Wave 9B: CSS splits, 200% zoom chrome/tiles, Store remove focus handoff, decorative settings spinner, and RunView Suspense fallbacks", () => {
    const installViewSource = read("views/new/InstallView.tsx");
    const appSettingsSource = read("views/app/AppSettingsSection.tsx");
    const storeOptionsSource = read("views/store/StoreDisplayOptionsPanel.tsx");
    const storeDrawerSource = read("views/store/StoreFallbackDrawer.tsx");
    const runViewSource = read("views/runs/RunView.tsx");
    const runGroupSource = read("views/runs/RunGroupView.tsx");
    const homeGridSource = read("views/apps/HomeAppGrid.tsx");
    const shellCss = read("styles/shell.css");
    const authPanelCss = read("styles/auth-panel.css");
    const baseCss = read("styles/base.css");
    const tokensCss = read("styles/tokens.css");
    const signInCss = read("styles/sign-in.css");
    const appViewsCss = read("styles/app-views.css");
    const waveACss = read("styles/wave-a.css");

    // Bare /new and #settings load only their scoped split stylesheets, and runs views drop app-views.css.
    const storePageSource = read("views/new/StorePage.tsx");
    const installAttemptRunnerSource = read("views/new/InstallAttemptRunner.tsx");
    const installSheetSource = read("views/new/InstallSheet.tsx");
    const appPageCss = read("views/app/app-page.css");
    expect(storePageSource).toContain('import "./install-browse.css";');
    expect(installViewSource).not.toContain('import "./install-browse.css";');
    expect(installViewSource).not.toContain('import "./install-view.css";');
    expect(installAttemptRunnerSource).toContain('import "./install-browse.css";');
    expect(installSheetSource).toContain('import "./install-browse.css";');
    expect(appSettingsSource).toContain('import "../new/install-connections.css";');
    expect(appSettingsSource).not.toContain('import "../new/install-view.css";');
    expect(storeOptionsSource).toContain('import "./StoreDisplayOptionsPanel.css";');
    expect(storeDrawerSource).toContain('import "./StoreFallbackDrawer.css";');
    expect(runViewSource).not.toContain('import "../../styles/app-views.css";');
    expect(runGroupSource).not.toContain('import "../../styles/app-views.css";');
    expect(waveACss).toContain(".av-run-summary {");
    expect(appViewsCss).not.toContain(".av-run-summary {");
    // Chunk-order-safe install CSS cascade + hidden-aware app section loading skeleton.
    expect(installViewCss).not.toContain(".iv-action-row .tg-btn { white-space: nowrap; }");
    expect(installSheetCss).toContain('.iv-configuration-content .iv-connection-row[data-connection-state="missing"]');
    expect(appPageCss).toContain(".ap-section-loading { display: grid; gap: var(--tg-s-3); }");
    expect(appPageCss).toContain(".ap-section-loading[hidden] { display: none; }");

    // 200% zoom / reflow ergonomics across shell, user-menu popover, tokens, sign-in, and HomeAppGrid.
    const userMenuPopoverCss = read("views/account/components/auth/UserMenuPopover.css");
    expect(userMenuPopoverCss).toContain("width: min(21rem, calc(100vw - 24px));");
    expect(userMenuPopoverCss).toContain("max-height: calc(100dvh - var(--tg-topbar-h) - var(--tg-mobile-tab-h) - 20px");
    expect(signInCss).toContain("width: min(100%, 26rem);");
    expect(shellCss).toContain("transform: translateY(calc(-120% - var(--tg-s-2)));");
    expect(shellCss).toContain("transform: translateY(0);");
    expect(tokensCss).toContain("--tg-mobile-tab-h: max(60px, 3.75rem);");
    expect(signInCss).toMatch(/\.auth-theme-btn\s*\{[^}]*width:\s*40px;\s*height:\s*40px;/u);
    expect(appViewsCss).toContain("--home-column-min: 18.5rem;");
    expect(appViewsCss).toContain("--home-column-min: 100%;");
    expect(appViewsCss).toMatch(/\.av-tile-wrap\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) 44px;/u);
    expect(appViewsCss).toMatch(/\.av-tile-menu-btn\s*\{[^}]*grid-column:\s*2;[^}]*width:\s*44px;[^}]*height:\s*44px;/u);
    expect(appViewsCss).toMatch(
      /\.av-tile-state\s*\{[^}]*display:\s*-webkit-box;[^}]*-webkit-line-clamp:\s*2;[^}]*-webkit-box-orient:\s*vertical;[^}]*white-space:\s*normal;[^}]*text-wrap:\s*pretty;[^}]*overflow:\s*hidden;/u,
    );
    expect(appViewsCss).toContain("--home-row-height: 5rem;");
    expect(appViewsCss).toContain("--home-row-height: 6rem;");
    expect(homeGridSource).toContain('columnSize.endsWith("rem")');

    // Targeted a11y/focus/Suspense fixes.
    expect(storeOptionsSource).toContain("document.activeElement === trigger");
    expect(storeOptionsSource).toContain("requestAnimationFrame(");
    expect(storeOptionsSource).toContain("data-remove-store={base}");
    expect(storeOptionsSource).toContain("<For each={serverBases()}>");
    expect(storeOptionsSource).not.toContain("<For each={props.statuses}>");
    expect(storeOptionsSource).toContain("statusByBase().get(base)");
    expect(appSettingsSource).toContain("<Spinner size={18} decorative />");
    expect(runViewSource).not.toMatch(/<Suspense>\s*<PolicyReasonList/u);
    expect(runViewSource).not.toMatch(/<Suspense>\s*<AppPhoneSection/u);
  });

  test("Wave 11B: startup/app CSS split, inline confirm stacking, ConfirmDialog wrap, billing craft, and Japanese devices copy", () => {
    const accountViewsCss = read("styles/account-views.css");
    const viewsCss = read("styles/views.css");
    const accountUsageCss = read("views/workspace/tabs/account-usage.css");
    const appShellSource = read("views/account/components/shell/AppShell.tsx");
    const policyReasonListSource = read("components/run/PolicyReasonList.tsx");
    const policyReasonListCss = read("components/run/PolicyReasonList.css");
    const jaAccountSource = read("i18n/account/ja.ts");

    const accountSubpagesCss = read("styles/account-subpages.css");
    const commercialBillingCss = read("components/billing/CommercialBillingPanel.css");

    // 1. Account inline confirm stacks vertically instead of crushing .acct-row-main.
    expect(accountSubpagesCss).toMatch(
      /\.acct-row:has\(\.acct-confirm\)\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/u,
    );
    expect(accountSubpagesCss).toMatch(
      /\.acct-row-actions\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*flex-wrap:\s*wrap;/u,
    );
    expect(accountSubpagesCss).toMatch(
      /\.acct-confirm\s*\{[^}]*flex-wrap:\s*wrap;[^}]*justify-content:\s*flex-start;[^}]*max-width:\s*100%;/u,
    );

    // 2. Signed-in-only component CSS lives in components-app.css (imported by AppShell),
    // while public /sign-in password fields are self-contained in password-auth.css.
    expect(appShellSource).toContain('import "../../../../styles/components-app.css";');
    expect(componentsCss).not.toContain(".tg-confirm-overlay");
    expect(componentsCss).not.toContain(".tg-table-wrap");
    expect(componentsCss).not.toContain(".tg-card {");
    expect(componentsCss).not.toContain(".policy-reasons {");
    expect(viewsCss).not.toContain(".install-status-notice");
    expect(componentsAppCss).toContain(".install-status-notice {");
    const confirmDialogCss = read("components/ConfirmDialogRenderer.css");
    expect(componentsAppCss).not.toContain(".tg-confirm-overlay");
    expect(confirmDialogCss).toMatch(
      /\.tg-confirm-message\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word;/u,
    );
    expect(componentsAppCss).toMatch(
      /\.tg-card-header-text\s*\{[^}]*flex:\s*1 1 14rem;[^}]*min-width:\s*0;/u,
    );
    expect(passwordAuthCss).toContain(".tg-field {");
    expect(passwordAuthCss).toContain(".tg-input {");
    expect(passwordAuthCss).toContain(".tg-input:focus-visible");
    expect(passwordAuthCss).toContain(".tg-input-invalid");
    expect(passwordAuthCss).toContain(".tg-input:disabled");

    // 3. PolicyReasonList owns its own CSS.
    expect(policyReasonListSource).toContain('import "./PolicyReasonList.css";');
    expect(policyReasonListCss).toContain(".policy-reasons {");

    // 4. CommercialBillingDetails auto-recharge icon does not squish and ledger cells wrap cleanly.
    const commercialBillingDetailsCss = read("components/billing/CommercialBillingDetails.css");
    expect(commercialBillingDetailsCss).toMatch(/\.wb-billing-auto-summary svg\s*\{\s*flex-shrink:\s*0;\s*\}/u);
    expect(commercialBillingDetailsCss).toMatch(/\.wb-billing-cell-stack\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
    expect(commercialBillingDetailsCss).toContain(".wb-billing-transactions-table .tg-table");

    // 5. Japanese /account/devices copy uses natural Japanese instead of raw English "instance".
    expect(jaAccountSource).not.toContain("このinstance");
  });
});
