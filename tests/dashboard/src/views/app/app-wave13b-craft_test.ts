import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) =>
  readFileSync(resolve(here, "../../../../../dashboard/src", rel), "utf8");

describe("Cycle 7 Wave 13B visual craft, responsive polish, and cross-route CSS pruning", () => {
  test("C7A2-04 & C7A2-10 & C7A2-14: App History card hover padding & 320px grouping, Sharing card frame, and 44px Danger options link", () => {
    const appPageCss = read("views/app/app-page.css");
    const appPagePanesCss = read("views/app/app-page-panes.css");

    // C7A2-04: History list is a framed hairline card with inline hover padding,
    // inset focus ring, and clean narrow-screen grouping without a bottom-left chasm.
    expect(appPagePanesCss).toMatch(
      /\.ap-history\s*\{[^}]*border:\s*1px solid var\(--tg-line\);[^}]*border-radius:\s*var\(--tg-r-lg\);[^}]*background:\s*var\(--tg-bg-elev\);/u,
    );
    expect(appPagePanesCss).toMatch(
      /\.ap-history-event\s*\{[^}]*padding:\s*var\(--tg-s-3\)\s+var\(--tg-s-4\);/u,
    );
    expect(appPagePanesCss).toContain(".ap-history-event:focus-visible { outline: 2px solid var(--tg-accent); outline-offset: -3px; }");
    const narrowBlock = appPagePanesCss.slice(appPagePanesCss.indexOf("@media (max-width: 39.99rem)"));
    expect(narrowBlock).toContain(".ap-history-event { padding: var(--tg-s-3);");
    expect(narrowBlock).toContain(".ap-history-event:has(> .tg-badge) > .ap-list-main { flex: 1 1 100%; }");
    expect(narrowBlock).not.toContain(".ap-history-link { margin-left: auto; }");

    // C7A2-10: Danger options link clears 44px touch height unconditionally.
    expect(appPageCss).toMatch(/\.ap-danger-options-link\s*\{[^}]*min-height:\s*44px;/u);

    // C7A2-14: Sharing member list uses elevated hairline card framing with row dividers.
    expect(appPagePanesCss).toMatch(
      /\.ap-sharing-members\s*\{[^}]*border:\s*1px solid var\(--tg-line\);[^}]*border-radius:\s*var\(--tg-r-lg\);[^}]*background:\s*var\(--tg-bg-elev\);/u,
    );
    expect(appPagePanesCss).toContain(".ap-sharing-members:empty { border: 0; background: transparent; }");
    expect(appPagePanesCss).toContain(".ap-sharing-members li + li { border-top: 1px solid var(--tg-line); }");
  });

  test("C7A2-06 & C7A2-12: Invalid-link alert alignment & symmetric padding, and full-width Store detail H1 on desktop", () => {
    const installBrowseCss = read("views/new/install-browse.css");
    const installAppChromeCss = read("views/new/install-app-chrome.css");

    expect(installBrowseCss).toContain(".iv-error p:first-child { margin-top: 0; }");
    expect(installBrowseCss).toContain(
      ".iv-browse-page > .iv-error { width: 100%; max-width: none; margin: 0 0 var(--tg-s-4); }",
    );
    expect(installAppChromeCss).toMatch(
      /\.iv-app-intro\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/u,
    );
    expect(installAppChromeCss).toMatch(
      /@media \(min-width:\s*48rem\)\s*\{[^@]*\.iv-app-intro h1\s*\{[^}]*max-width:\s*none;[^}]*text-wrap:\s*pretty;/u,
    );
  });

  test("C7A2-08 & C7A2-09 & C7A2-11: Custom .tg-select chevron, circular 200% zoom badge, Store footer CLS guard, and 320px single-line sign-in buttons", () => {
    const componentsAppCss = read("styles/components-app.css");
    const shellCss = read("styles/shell.css");
    const signInCss = read("styles/sign-in.css");

    // C7A2-11: Custom chevron on .tg-select in dark and light themes + forced-colors fallback
    // matching the (0, 3, 0) Light-theme specificity so High Contrast Mode drops the SVG chevron.
    expect(componentsAppCss).toMatch(
      /\.tg-select\s*\{[^}]*appearance:\s*none;[^}]*padding-right:\s*36px;[^}]*background-position:\s*right 12px center;/u,
    );
    const lightSelectIdx = componentsAppCss.indexOf(':root[data-theme="light"] .tg-select {');
    const forcedSelectIdx = componentsAppCss.indexOf("@media (forced-colors: active)");
    expect(lightSelectIdx).toBeGreaterThan(-1);
    expect(forcedSelectIdx).toBeGreaterThan(lightSelectIdx);
    expect(componentsAppCss).toMatch(
      /@media \(forced-colors:\s*active\)\s*\{\s*\.tg-select,\s*:root\[data-theme="light"\] \.tg-select\s*\{[^}]*appearance:\s*auto;[^}]*background-image:\s*none;/u,
    );
    expect(componentsAppCss).toMatch(/\.tg-input::placeholder,\s*\.tg-textarea::placeholder\s*\{[^}]*opacity:\s*1;/u);
    expect(read("styles/password-auth.css")).toMatch(/\.tg-input::placeholder\s*\{[^}]*opacity:\s*1;/u);
    expect(read("styles/connections-views.css")).toMatch(/\.conn-search input::placeholder\s*\{[^}]*opacity:\s*1;/u);
    expect(read("styles/connections-views.css")).toContain("styles/settings-surface.css");
    expect(componentsAppCss).not.toMatch(/\.tg-select-invalid[^}]*background:/u);

    // C7A2-09 & C7A2-02: Proportional circular count badge and footer CLS guard for Store initial load.
    expect(shellCss).toMatch(
      /\.user-menu-count\s*\{[^}]*min-width:\s*1\.45em;[^}]*height:\s*1\.45em;[^}]*padding:\s*0 0\.4em;[^}]*line-height:\s*1;/u,
    );
    expect(shellCss).toContain("[data-tcs-initial-load]");

    // C7A2-08 & C7A2-10: Single-line OAuth buttons at <=360px and 40px/44px theme switcher.
    expect(signInCss).toMatch(/\.auth-theme-btn\s*\{[^}]*width:\s*40px;\s*height:\s*40px;/u);
    expect(signInCss).toMatch(
      /@media \(max-width:\s*360px\)\s*\{[^@]*\.sign-in-btn\s*\{[^}]*padding:\s*12px 14px;[^}]*gap:\s*10px;/u,
    );
    expect(signInCss).toMatch(
      /@media \(max-width:\s*360px\)\s*\{[^@]*\.sign-in-icon\s*\{[^}]*width:\s*28px;[^}]*height:\s*28px;/u,
    );
  });

  test("Auditor T Rank 1C: app-page.css moves pane-only rules into app-page-panes.css, drops dead selectors, and all app panes import it", () => {
    const appPageCss = read("views/app/app-page.css");
    const appPagePanesCss = read("views/app/app-page-panes.css");

    for (const moved of [
      ".ap-version-disclosure",
      ".ap-uninstall-schedule-disclosure",
      ".ap-uninstall-details",
      ".ap-problem-details",
      ".ap-more-notices",
      ".ap-problems",
      ".ap-problem {",
      ".ap-facts {",
      ".ap-version-target",
      ".ap-list {",
      ".ap-linked-face",
      ".ap-version-form",
      ".ap-clouds {",
      ".ap-count {",
      ".ap-cost {",
      ".ap-uninstall-flow {",
      ".ap-problem-run-link",
    ]) {
      expect(appPageCss, `app-page.css must drop ${moved}`).not.toContain(moved);
      expect(appPagePanesCss, `app-page-panes.css must own ${moved}`).toContain(moved);
    }

    for (const dead of [".ap-impact", ".tg-form-field"]) {
      expect(appPageCss).not.toContain(dead);
      expect(appPagePanesCss).not.toContain(dead);
    }

    for (const pane of [
      "views/app/AppAttentionSection.tsx",
      "views/app/AppVersionSection.tsx",
      "views/app/AppLinkedSection.tsx",
      "views/app/AppCreatedSection.tsx",
      "views/app/AppDangerSection.tsx",
    ]) {
      expect(read(pane), `${pane} must import app-page-panes.css`).toContain('import "./app-page-panes.css";');
    }
  });

  test("Auditor T Ranks 3 & 7: cross-route CSS splits prune components-app, wave-b, wave-c, and account-views cleanly", () => {
    const componentsAppCss = read("styles/components-app.css");
    const settingsSurfaceCss = read("styles/settings-surface.css");
    const dataTableCss = read("components/ui/DataTable.css");
    const kvListCss = read("components/ui/KVList.css");
    const waveBCss = read("styles/wave-b.css");
    const accountUsageCss = read("views/workspace/tabs/account-usage.css");
    const waveCCss = read("styles/wave-c.css");
    const connectionCreateCss = read("styles/connection-create.css");
    const apiKeysCss = read("styles/api-keys.css");
    const accountViewsCss = read("styles/account-views.css");
    const usageBlockCss = read("views/workspace/connections/ConnectionUsageBlock.css");

    // 1. components-app.css drops dead .tg-tabs/.tg-tab* and extracts settings-surface, DataTable, KVList.
    expect(componentsAppCss).not.toContain(".tg-tabs");
    expect(componentsAppCss).not.toContain(".tg-tab");
    expect(componentsAppCss).not.toContain(".tg-settings-");
    expect(componentsAppCss).not.toContain(".acct-page");
    expect(componentsAppCss).not.toContain(".tg-table");
    expect(componentsAppCss).not.toContain(".tg-kv");
    expect(settingsSurfaceCss).toContain(".acct-page {");
    expect(settingsSurfaceCss).toContain(".tg-settings-group {");
    expect(dataTableCss).toContain(".tg-table-wrap {");
    expect(kvListCss).toContain(".tg-kv {");
    expect(read("views/account/AccountView.tsx")).toContain('import "../../styles/settings-surface.css";');
    expect(read("views/workspace/ConnectionsView.tsx")).toContain('import "../../styles/settings-surface.css";');
    expect(read("components/DeferredSettings.tsx")).toContain('import "../styles/settings-surface.css";');
    expect(read("views/workspace/tabs/BillingTab.tsx")).toContain('import "../../../styles/settings-surface.css";');
    expect(read("components/ui/DataTable.tsx")).toContain('import "./DataTable.css";');
    expect(read("components/ui/KVList.tsx")).toContain('import "./KVList.css";');
    const uiIndex = read("components/ui/index.ts");
    expect(uiIndex).not.toContain("DataTable");
    expect(uiIndex).not.toContain("KVList");
    expect(read("components/billing/CommercialBillingDetails.tsx")).toContain('from "../ui/DataTable.tsx"');
    expect(read("components/billing/CommercialBillingPanel.tsx")).not.toContain('from "../ui/DataTable.tsx"');
    expect(read("views/runs/RunExpertDetails.tsx")).toContain('from "../../components/ui/KVList.tsx"');
    expect(read("views/account/components/SignInMethodsCard.tsx")).not.toContain("KVList");
    const viteConfig = readFileSync(resolve(here, "../../../../../dashboard/vite.config.ts"), "utf8");
    expect(viteConfig).toContain("src\\/components\\/ui\\/(?!DataTable\\.(?:tsx|css)$|KVList\\.(?:tsx|css)$)");

    // 2. wave-b.css drops Billing & platform-contribution rules -> CommercialBillingPanel.css & account-usage.css.
    const commercialBillingCss = read("components/billing/CommercialBillingPanel.css");
    expect(waveBCss).not.toContain(".wb-billing-");
    expect(waveBCss).not.toContain(".platform-contribution-");
    expect(waveBCss).toContain(".wb-disclosure > summary");
    expect(commercialBillingCss).toContain(".wb-billing-native {");
    expect(accountUsageCss).toContain(".platform-contribution-frame {");
    expect(read("views/workspace/tabs/BillingTab.tsx")).not.toContain('import "../../../styles/wave-b.css";');
    expect(read("views/workspace/tabs/BillingTab.tsx")).toContain('import "./account-usage.css";');
    expect(read("components/billing/CommercialBillingPanel.tsx")).toContain(
      'import "./CommercialBillingPanel.css";',
    );

    // 3. wave-c.css keeps Notifications and splits connection-create & api-keys.
    expect(waveCCss).toContain(".wc-notif-list {");
    expect(waveCCss).not.toContain(".wc-guided");
    expect(waveCCss).not.toContain(".wc-env-pair");
    expect(waveCCss).not.toContain(".wc-api-keys");
    expect(connectionCreateCss).toContain(".wc-guided {");
    expect(connectionCreateCss).toContain(".wc-env-pair {");
    expect(apiKeysCss).toContain(".wc-api-keys {");
    expect(apiKeysCss).toContain(".acct-account .wc-api-key-create {");
    expect(read("views/workspace/connections/ConnectionCreateForm.tsx")).toContain(
      'import "../../../styles/connection-create.css";',
    );
    expect(read("views/workspace/connections/ConnectionCreateForm.tsx")).not.toContain(
      'import "../../../styles/wave-c.css";',
    );
    expect(read("views/account/components/TakosumiApiKeysCard.tsx")).toContain(
      'import "../../../styles/api-keys.css";',
    );
    expect(read("views/account/components/TakosumiApiKeysCard.tsx")).not.toContain(
      'import "../../../styles/wave-c.css";',
    );
    expect(read("views/account/components/NotificationDevicesCard.tsx")).toContain(
      'import "../../../styles/account-subpages.css";',
    );
    expect(read("views/account/components/NotificationDevicesCard.tsx")).not.toContain(
      'import "../../../styles/wave-c.css";',
    );

    // 4. account-views.css splits ConnectionUsageBlock & API-key overrides.
    expect(accountViewsCss).not.toContain(".conn-usage-block");
    expect(accountViewsCss).not.toContain(".acct-quota-compact-link");
    expect(accountViewsCss).not.toContain(".acct-account .wc-api-keys");
    expect(usageBlockCss).toContain(".conn-usage-block {");
    expect(usageBlockCss).toContain(".acct-quota-compact-link {");
    expect(read("views/workspace/connections/ConnectionUsageBlock.tsx")).toContain(
      'import "./ConnectionUsageBlock.css";',
    );
    expect(read("views/workspace/tabs/BillingCloudUsageSection.tsx")).toMatch(
      /const ConnectionUsageBlock = lazy\(\s*routeModule\(\(\) => import\("\.\.\/connections\/ConnectionUsageBlock\.tsx"\)\),\s*\);/u,
    );
  });
});
