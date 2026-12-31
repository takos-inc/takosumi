import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Resource } from "solid-js";
import { settledOrUndefined } from "../../../dashboard/src/lib/resource-read.ts";
import * as controlApi from "../../../dashboard/src/lib/control-api.ts";
import * as controlApiConnections from "../../../dashboard/src/lib/control-api-connections.ts";
import * as controlApiConnectionsRead from "../../../dashboard/src/lib/control-api-connections-read.ts";
import * as controlApiConnectionsManage from "../../../dashboard/src/lib/control-api-connections-manage.ts";

const DASHBOARD_SRC = resolve(import.meta.dir, "../../../dashboard/src");
const readSrc = (relPath: string) =>
  readFileSync(resolve(DASHBOARD_SRC, relPath), "utf8");

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/^\s*\/\/.*$/gmu, "");
}

describe("Wave 17B — C10A-03 non-suspending resource reads & BillingTab/CommercialBillingPanel stability", () => {
  const txSource = readSrc("components/billing/commercial-billing-transactions.ts");
  const panelSource = readSrc("components/billing/CommercialBillingPanel.tsx");
  const billingTabSource = readSrc("views/workspace/tabs/BillingTab.tsx");

  test("commercial-billing-transactions, CommercialBillingPanel, and BillingTab read via settledOrUndefined instead of raw resource calls", () => {
    expect(txSource).toContain('import { settledOrUndefined } from "../../lib/resource-read.ts";');
    expect(txSource).toContain("return settledOrUndefined(page);");
    expect(txSource).not.toContain("return page();");

    expect(panelSource).toContain('import { settledOrUndefined } from "../../lib/resource-read.ts";');
    expect(panelSource).toContain("return settledOrUndefined(snapshot);");
    expect(panelSource).not.toContain("return snapshot();");
    expect(panelSource).toContain("const retrySnapshot = (button: HTMLButtonElement) => {");
    expect(panelSource).toContain('tabindex="-1"');
    expect(panelSource).toContain("ref={walletHeadingRef}");
    expect(panelSource).toContain("ref={configHeadingRef}");
    expect(panelSource).toContain("ref={panelSectionRef}");
    expect(panelSource).toContain("onClick={(event) => retrySnapshot(event.currentTarget)}");

    expect(billingTabSource).toContain(
      'import { readyOrUndefined, settledOrUndefined } from "../../../lib/resource-read.ts";',
    );
    expect(billingTabSource).toContain("settledOrUndefined(billing)");
    expect(billingTabSource).not.toContain("billing()");
    expect(billingTabSource).toContain("busy={billing.loading}");
  });

  test("settledOrUndefined keeps last settled value on refreshing without reading .latest while pending or errored", () => {
    let latestReads = 0;
    const fakeResource = <T,>(cfg: {
      readonly state: Resource<T>["state"];
      readonly value?: T;
      readonly error?: unknown;
    }): Resource<T> =>
      Object.defineProperties(() => cfg.value as T, {
        state: { get: () => cfg.state },
        error: { get: () => cfg.error },
        loading: {
          get: () => cfg.state === "pending" || cfg.state === "refreshing",
        },
        latest: {
          get: () => {
            latestReads += 1;
            if (cfg.error !== undefined) throw cfg.error;
            return cfg.value as T;
          },
        },
      }) as unknown as Resource<T>;

    expect(settledOrUndefined(fakeResource({ state: "pending" }))).toBeUndefined();
    expect(settledOrUndefined(fakeResource({ state: "unresolved" }))).toBeUndefined();
    expect(
      settledOrUndefined(fakeResource({ state: "errored", error: new Error("503") })),
    ).toBeUndefined();
    expect(latestReads).toBe(0);
    expect(
      settledOrUndefined(fakeResource({ state: "refreshing", value: { ok: true } })),
    ).toEqual({ ok: true });
    expect(
      settledOrUndefined(fakeResource({ state: "ready", value: { ok: true } })),
    ).toEqual({ ok: true });
    expect(latestReads).toBe(2);
  });
});

describe("Wave 17B — Rank 4: CommercialBillingPanel lazy disclosure split", () => {
  const panelSource = readSrc("components/billing/CommercialBillingPanel.tsx");
  const panelCss = readSrc("components/billing/CommercialBillingPanel.css");
  const detailsSource = readSrc("components/billing/CommercialBillingDetails.tsx");
  const detailsCss = readSrc("components/billing/CommercialBillingDetails.css");

  test("keeps the 3 <details><summary> shells synchronous while lazy-loading CommercialBillingDetails and ledger CSS", () => {
    // Synchronous summary shells remain in CommercialBillingPanel for 0.0000 CLS.
    expect(panelSource).toContain('class="wb-billing-auto-disclosure"');
    expect(panelSource.match(/class="wb-billing-disclosure"/gu)?.length).toBe(2);
    expect(panelSource.match(/onPointerEnter=\{preloadCommercialBillingDetails\}/gu)?.length).toBe(3);
    expect(panelSource.match(/onFocus=\{preloadCommercialBillingDetails\}/gu)?.length).toBe(3);
    expect(panelSource.match(/onTouchStart=\{preloadCommercialBillingDetails\}/gu)?.length).toBe(3);

    // Cold CommercialBillingPanel has zero static imports of DataTable, transactions, or auto-recharge mutations.
    expect(panelSource).not.toContain("DataTable");
    expect(panelSource).not.toContain("commercial-billing-transactions.ts");
    expect(panelSource).not.toContain("updateCommercialBillingAutoRecharge");
    expect(panelSource).not.toContain("Checkbox");
    expect(panelSource).toMatch(
      /const CommercialBillingDetails = lazy\(\s*routeModule\(\(\) => import\("\.\/CommercialBillingDetails\.tsx"\)\),?\s*\);/u,
    );
    expect(panelSource).toContain(
      'if (typeof navigator !== "undefined" && navigator.onLine === false) return;',
    );
    expect(panelSource).toContain("CommercialBillingDetails.preload()");

    // All 3 bodies mount only on open behind ErrorBoundary (offline/stale-asset aware) + Suspense,
    // and reset when !completeSnapshot() unmounts their <details> shells.
    expect(panelSource).toContain("<Show when={autoRechargeOpened()}>");
    expect(panelSource).toContain("<Show when={transactionsOpened()}>");
    expect(panelSource).toContain("<Show when={paymentsOpened()}>");
    expect(panelSource).toMatch(
      /if\s*\(!completeSnapshot\(\)\)\s*\{\s*setAutoRechargeOpened\(false\);\s*setTransactionsOpened\(false\);\s*setPaymentsOpened\(false\);\s*\}/u,
    );
    expect(panelSource).toContain("function CommercialBillingDetailsLoadError(");
    expect(panelSource).toContain("OfflineRouteError");
    expect(panelSource).toContain("failedRouteModule(props.err)");
    expect(panelSource).toContain("isLikelyStaleAssetError(props.err)");
    expect(panelSource).toContain("reloadForStaleAsset(props.err)");
    expect(panelSource).toContain("reloadDashboard(props.err)");
    expect(panelSource).toContain("cancelDashboardRecovery(props.err)");
    expect(stripComments(panelSource).match(/<CommercialBillingDetailsLoadError\b/gu)?.length).toBe(3);
    expect(stripComments(panelSource).match(/<Suspense\b/gu)?.length).toBe(3);

    // Lazy details chunk owns DataTable, transactions, auto-recharge mutation, and ledger table CSS.
    expect(detailsSource).toContain('import "./CommercialBillingDetails.css";');
    expect(detailsSource).toContain('import DataTable, { type Column } from "../ui/DataTable.tsx";');
    expect(detailsSource).toContain('from "./commercial-billing-transactions.ts"');
    expect(detailsSource).toContain("updateCommercialBillingAutoRecharge");
    expect(detailsSource).toContain("transactions.open();");
    expect(detailsSource).toContain("const retryTransactions = (button: HTMLButtonElement) => {");

    expect(panelCss).not.toContain(".wb-billing-table");
    expect(panelCss).not.toContain(".wb-billing-transactions-table");
    expect(panelCss).not.toContain(".wb-billing-auto-body");
    expect(panelCss).not.toContain(".wb-billing-payment-actions");
    expect(panelCss).not.toContain(".wb-billing-cell-stack");
    expect(detailsCss).toContain(".wb-billing-table {");
    expect(detailsCss).toContain(".wb-billing-transactions-table .tg-table");
    expect(detailsCss).toContain(".wb-billing-auto-body {");
    expect(detailsCss).toContain(".wb-billing-payment-actions {");
    expect(detailsCss).toContain("@media (max-width: 640px)");
    expect(detailsCss).toContain("@media (forced-colors: active)");
  });
});

describe("Wave 17B — Rank 2 & C10A-05: Account subpage decoupling, CSS hygiene, and ProfileSection ErrorBoundary", () => {
  const accountView = readSrc("views/account/AccountView.tsx");
  const profileSection = readSrc("views/account/sections/ProfileSection.tsx");
  const billingTab = readSrc("views/workspace/tabs/BillingTab.tsx");
  const cloudUsageSection = readSrc("views/workspace/tabs/BillingCloudUsageSection.tsx");
  const devicesCard = readSrc("views/account/components/NotificationDevicesCard.tsx");
  const settingsSurfaceCss = readSrc("styles/settings-surface.css");
  const accountViewCss = readSrc("views/account/AccountView.css");
  const accountViewsCss = readSrc("styles/account-views.css");
  const accountSubpagesCss = readSrc("styles/account-subpages.css");
  const apiKeysCss = readSrc("styles/api-keys.css");
  const accountUsageCss = readSrc("views/workspace/tabs/account-usage.css");

  test("Rank 2a: AccountView lazy-loads ProfileSection, supports preloading 'profile', and moves account-views.css + nav links into ProfileSection", () => {
    expect(accountView).not.toContain('import ProfileSection from "./sections/ProfileSection.tsx"');
    expect(accountView).toContain(
      'const ProfileSection = lazy(routeModule(() => import("./sections/ProfileSection.tsx")));',
    );
    expect(accountView).not.toContain("account-views.css");
    expect(accountView).not.toContain("ACCOUNT_LINK_ICONS");
    expect(accountView).not.toMatch(/\b(?:Receipt|KeyRound|Bell|ChevronRight)\b/u);
    expect(accountView).toContain('sectionOrPath === "profile" || sectionOrPath === "me"');
    expect(accountView).toContain("ProfileSection.preload()");
    expect(accountView).toContain('preloadAccountSection("profile")');
    expect(accountView).toContain("preloadSection={preloadAccountSection}");
    expect(profileSection).toContain("props.preloadSection(id)");
    expect(profileSection).not.toContain("../AccountView.tsx");

    expect(profileSection).toContain('import "../../../styles/account-views.css";');
    expect(profileSection).toContain(
      'const ACCOUNT_LINK_ICONS = { usage: Receipt, cli: KeyRound, devices: Bell } as const;',
    );
    expect(profileSection).toContain('<nav class="tg-settings-group" aria-label={t("account.sectionsLabel")}>');
    expect(profileSection).toContain("onPointerEnter={() => preloadAccountSection(item.id)}");
    expect(profileSection).toContain("onFocus={() => preloadAccountSection(item.id)}");
    expect(profileSection).toContain("onTouchStart={() => preloadAccountSection(item.id)}");
  });

  test("Rank 2b: BillingTab and BillingCloudUsageSection drop account-subpages.css, NotificationDevicesCard drops api-keys.css, and shared CSS moves cleanly without dead selectors", () => {
    expect(billingTab).not.toContain("account-subpages.css");
    expect(cloudUsageSection).not.toContain("account-subpages.css");
    expect(cloudUsageSection).toContain('import "./billing-cloud-usage.css";');
    expect(devicesCard).not.toContain("api-keys.css");
    expect(devicesCard).toContain('import "../../../styles/account-subpages.css";');

    for (const selector of [
      ".tg-settings-back {",
      ".tg-settings-section-head {",
    ]) {
      expect(settingsSurfaceCss).toContain(selector);
      expect(accountViewsCss).not.toContain(selector);
      expect(accountSubpagesCss).not.toContain(selector);
    }

    // Account-only .acct-* layout/override rules split into AccountView.css (imported after
    // settings-surface.css by AccountView.tsx) so /connections & DeferredSettings skip them
    // while .acct-account overrides still beat .tg-settings-group :first-child/:last-child.
    expect(accountView.indexOf('import "./AccountView.css";')).toBeGreaterThan(
      accountView.indexOf('import "../../styles/settings-surface.css";'),
    );
    for (const selector of [
      ".acct-section {",
      ".acct-stack {",
      ".acct-list-section {",
      ".acct-list-title {",
      ".acct-account .tg-settings-group > * {",
    ]) {
      expect(accountViewCss).toContain(selector);
      expect(settingsSurfaceCss).not.toContain(selector);
      expect(accountViewsCss).not.toContain(selector);
      expect(accountSubpagesCss).not.toContain(selector);
    }
    expect(settingsSurfaceCss).toContain(".tg-settings-group > :last-child");
    expect(accountViewCss.indexOf(".acct-account .acct-stack {")).toBeGreaterThan(
      accountViewCss.indexOf(".acct-stack {"),
    );

    expect(accountUsageCss).toContain(".acct-row-amount {");
    expect(accountSubpagesCss).not.toContain(".acct-row-amount");
    expect(accountSubpagesCss).not.toContain(".acct-confirm-msg");
    expect(accountSubpagesCss).toContain(".wc-form-actions {");
    expect(accountSubpagesCss).toContain(".acct-account .acct-row-actions > .tg-btn-ghost");
    expect(apiKeysCss).not.toContain(".wc-form-actions {");
    expect(apiKeysCss).not.toContain(".acct-account .acct-row-actions > .tg-btn-ghost");
  });

  test("C10A-05: ProfileSection upgrades SignInMethodsCard ErrorBoundary with offline and stale-asset recovery", () => {
    const lazyChunkError = readSrc("lib/lazy-chunk-error.ts");
    expect(profileSection).toContain("function SignInMethodsLoadError(");
    expect(profileSection).toContain("<SignInMethodsLoadError error={error} retry={retry} />");
    expect(profileSection).toContain("useLazyChunkError(props.error, { autoReloadStaleAsset: true })");
    expect(profileSection).toContain("chunkError.isCheckingReload()");
    expect(profileSection).toContain("onClick={chunkError.reload}");
    expect(lazyChunkError).toContain("error instanceof OfflineRouteError");
    expect(lazyChunkError).toContain("failedRouteModule(error)");
    expect(lazyChunkError).toContain("isLikelyStaleAssetError(error)");
    expect(lazyChunkError).toContain("reloadForStaleAsset(error)");
    expect(lazyChunkError).toContain("reloadDashboard(error)");
    expect(lazyChunkError).toContain("checkingDashboardAsset(error)");
    expect(lazyChunkError).toContain("cancelDashboardRecovery(error)");
  });
});

describe("Wave 17B — Rank 7 & C10A-07: Lazy SignInPasswordForm, CSS deduplication, and focus recovery", () => {
  const cardSource = readSrc("views/account/components/SignInMethodsCard.tsx");
  const cardCss = readSrc("views/account/components/SignInMethodsCard.css");
  const formSource = readSrc("views/account/components/SignInPasswordForm.tsx");
  const passwordAuthCss = readSrc("styles/password-auth.css");
  const apiKeysSource = readSrc("views/account/components/TakosumiApiKeysCard.tsx");
  const devicesSource = readSrc("views/account/components/NotificationDevicesCard.tsx");
  const passwordSignInSource = readSrc("views/auth/PasswordSignIn.tsx");

  test("Rank 7: extracts SignInPasswordForm lazily and drops duplicate password-auth.css from SignInMethodsCard while keeping password-auth.css intact for /sign-in", () => {
    expect(cardSource).not.toContain("password-auth.css");
    expect(cardSource).not.toContain("setAccountPassword");
    expect(cardSource).not.toContain("passwordErrorKey");
    expect(cardSource).not.toContain("validNewPassword");
    expect(cardSource).not.toContain("FormField");
    expect(cardSource).not.toContain("Input");
    expect(cardSource).not.toContain("isImeComposing");
    expect(cardSource).not.toContain("refreshSession");

    expect(cardSource).toMatch(
      /const SignInPasswordForm = lazy\(\s*routeModule\(\(\) => import\("\.\/SignInPasswordForm\.tsx"\)\),?\s*\);/u,
    );
    expect(cardSource).toContain("SignInPasswordForm.preload()");
    expect(cardSource).toContain("onPointerEnter={preloadPasswordForm}");
    expect(cardSource).toContain("onFocus={preloadPasswordForm}");
    expect(cardSource).toContain("onTouchStart={preloadPasswordForm}");
    expect(cardSource).toContain("<PasswordFormLoadError");
    expect(cardSource).toContain("OfflineRouteError");
    expect(cardSource).toContain("failedRouteModule(props.error)");
    expect(cardSource).toContain("isLikelyStaleAssetError(props.error)");
    expect(cardSource).toContain("reloadDashboard(props.error)");
    expect(cardSource).toContain("cancelDashboardRecovery(props.error)");

    expect(formSource).toContain("setAccountPassword");
    expect(formSource).toContain("passwordErrorKey");
    expect(formSource).toContain("validNewPassword");
    expect(formSource).toContain("isImeComposing");
    expect(formSource).toContain("noValidate");

    expect(cardCss).toContain(".acct-sign-in-password {");
    expect(cardCss).toContain(".acct-sign-in-methods .password-form {");
    expect(cardCss).toContain(".acct-sign-in-methods > * + .password-form {");
    expect(cardCss).toContain(".acct-sign-in-methods .tg-toast {");
    // Public /sign-in rules remain untouched in password-auth.css.
    expect(passwordAuthCss).toContain(".password-sign-in");
    expect(passwordAuthCss).toContain(".tg-field {");
    expect(passwordAuthCss).toContain(".tg-input {");
  });

  test("C10A-07: restores keyboard focus when Retry or Reset buttons unmount across SignInMethodsCard, TakosumiApiKeysCard, NotificationDevicesCard, and PasswordSignIn", () => {
    // SignInMethodsCard: methods.error Retry, passkeyAvailable.error Retry, and post-save refetch error fallback.
    expect(cardSource).toContain("ref={sectionHeadingRef}");
    expect(cardSource).toContain('tabindex="-1"');
    expect(cardSource).toContain("ref={methodsRetryRef}");
    expect(cardSource).toContain("ref={passkeyRetryRef}");
    expect(cardSource).toContain("(methodsRetryRef?.isConnected ? methodsRetryRef : undefined)");
    expect(cardSource).toContain("(sectionHeadingRef?.isConnected ? sectionHeadingRef : undefined)");
    expect(cardSource).toContain("const retryMethods = (button: HTMLButtonElement) => {");
    expect(cardSource).toContain("const retryPasskey = (button: HTMLButtonElement) => {");
    expect(cardSource).toContain("onClick={(event) => retryMethods(event.currentTarget)}");
    expect(cardSource).toContain("onClick={(event) => retryPasskey(event.currentTarget)}");

    // TakosumiApiKeysCard: scopeCatalog.error Retry & keys.error Retry.
    expect(apiKeysSource).toContain("const retryScopeCatalog = (button: HTMLButtonElement) => {");
    expect(apiKeysSource).toContain("const retryKeysList = (button: HTMLButtonElement) => {");
    expect(apiKeysSource).toContain("ref={listHeadingRef} tabindex=\"-1\"");
    expect(apiKeysSource).toContain("onClick={(event) => retryScopeCatalog(event.currentTarget)}");
    expect(apiKeysSource).toContain("onClick={(event) => retryKeysList(event.currentTarget)}");

    // NotificationDevicesCard: list.error Retry.
    expect(devicesSource).toContain("const retryDevicesList = (button: HTMLButtonElement) => {");
    expect(devicesSource).toContain("ref={listHeadingRef} tabindex=\"-1\"");
    expect(devicesSource).toContain("onClick={(event) => retryDevicesList(event.currentTarget)}");

    // PasswordSignIn: secondary auth.signIn reset button restores focus to remounted username input.
    expect(passwordSignInSource).toContain("let usernameRef: HTMLInputElement | undefined;");
    expect(passwordSignInSource).toContain("ref={usernameRef}");
    expect(passwordSignInSource).toContain("usernameRef.focus({ preventScroll: true });");
  });
});

describe("Wave 17B — Rank 8 part 1: control-api-connections Read/Manage split", () => {
  const barrelSource = readSrc("lib/control-api-connections.ts");
  const readSource = readSrc("lib/control-api-connections-read.ts");
  const manageSource = readSrc("lib/control-api-connections-manage.ts");
  const connectionsTab = readSrc("views/workspace/tabs/ConnectionsTab.tsx");
  const cloudUsageSection = readSrc("views/workspace/tabs/BillingCloudUsageSection.tsx");

  test("splits read and manage modules cleanly while keeping control-api-connections.ts as a pure re-export barrel with 100% export identity", () => {
    expect(barrelSource).not.toContain("export async function ");
    expect(barrelSource).not.toContain("export function ");
    expect(barrelSource).toContain('from "./control-api-connections-read.ts"');
    expect(barrelSource).toContain('from "./control-api-connections-manage.ts"');

    // Read module has zero mutation helpers or runtime takosumi-contract imports.
    expect(readSource).not.toContain("notifyConnectionMutated");
    expect(readSource).not.toContain("control-session-bridge");
    expect(readSource).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"takosumi-contract/mu);
    for (const writeFn of [
      "createConnection",
      "testConnection",
      "revokeConnection",
      "startConnectionOAuth",
      "startTakoformV1DirectLogin",
      "pollTakoformV1DirectLogin",
    ]) {
      expect(readSource).not.toContain(`export async function ${writeFn}(`);
      const start = manageSource.indexOf(`export async function ${writeFn}(`);
      expect(start).toBeGreaterThan(-1);
      const nextExport = manageSource.indexOf("\nexport ", start + 1);
      const body = manageSource.slice(start, nextExport === -1 ? undefined : nextExport);
      expect(body).toContain("notifyConnectionMutated()");
    }
    expect(manageSource).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"takosumi-contract/mu);

    // Every runtime export of read and manage is re-exported identically by the barrel and control-api.ts.
    for (const [label, mod] of [
      ["read", controlApiConnectionsRead],
      ["manage", controlApiConnectionsManage],
    ] as const) {
      for (const [key, value] of Object.entries(mod)) {
        expect(
          (controlApiConnections as Record<string, unknown>)[key],
          `control-api-connections.ts must re-export ${label}.${key}`,
        ).toBe(value);
        expect(
          (controlApi as Record<string, unknown>)[key],
          `control-api.ts must re-export ${label}.${key}`,
        ).toBe(value);
      }
    }

    // ConnectionsTab and BillingCloudUsageSection import directly from control-api-connections-read.ts.
    expect(connectionsTab).toContain('from "../../../lib/control-api-connections-read.ts"');
    expect(connectionsTab).not.toContain('from "../../../lib/control-api-connections.ts"');
    expect(connectionsTab).not.toContain("control-api-connections-manage.ts");

    expect(cloudUsageSection).toContain('from "../../../lib/control-api-connections-read.ts"');
    expect(cloudUsageSection).not.toContain('from "../../../lib/control-api-connections.ts"');
    expect(cloudUsageSection).not.toContain("control-api-connections-manage.ts");
  });

  test("CSS tokens and em-dash hygiene hold across all Wave 17B files", () => {
    const tokensCss = readSrc("styles/tokens.css");
    const definedTokens = new Set(
      Array.from(tokensCss.matchAll(/(--tg-[a-z0-9-]+)\s*:/gu), (m) => m[1]!),
    );
    for (const cssPath of [
      "components/billing/CommercialBillingPanel.css",
      "components/billing/CommercialBillingDetails.css",
      "views/workspace/tabs/account-usage.css",
      "styles/settings-surface.css",
      "views/account/AccountView.css",
      "styles/account-views.css",
      "styles/account-subpages.css",
      "styles/api-keys.css",
      "views/account/components/SignInMethodsCard.css",
    ]) {
      const css = readSrc(cssPath);
      for (const match of css.matchAll(/var\((--tg-[a-z0-9-]+)\)/gu)) {
        expect(definedTokens.has(match[1]!), `${cssPath}: undefined ${match[1]}`).toBe(true);
      }
    }
    for (const tsPath of [
      "components/billing/commercial-billing-transactions.ts",
      "components/billing/CommercialBillingPanel.tsx",
      "components/billing/CommercialBillingDetails.tsx",
      "views/workspace/tabs/BillingTab.tsx",
      "views/workspace/tabs/BillingCloudUsageSection.tsx",
      "views/account/AccountView.tsx",
      "views/account/sections/ProfileSection.tsx",
      "views/account/components/SignInMethodsCard.tsx",
      "views/account/components/SignInPasswordForm.tsx",
      "views/account/components/TakosumiApiKeysCard.tsx",
      "views/account/components/NotificationDevicesCard.tsx",
      "views/auth/PasswordSignIn.tsx",
      "lib/control-api-connections.ts",
      "lib/control-api-connections-read.ts",
      "lib/control-api-connections-manage.ts",
      "views/workspace/tabs/ConnectionsTab.tsx",
    ]) {
      expect(stripComments(readSrc(tsPath)), `${tsPath} has em-dash in code`).not.toContain(
        "\u2014",
      );
    }
  });
});
