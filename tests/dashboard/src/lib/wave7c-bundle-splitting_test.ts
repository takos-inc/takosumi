import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CapsuleAppScreen } from "takosumi-contract";
import * as appLinks from "../../../../dashboard/src/lib/app-links.ts";
import * as appUrl from "../../../../dashboard/src/lib/app-url.ts";
import { PROVIDER_CONNECTIONS_PATH as returnContextConnectionsPath } from "../../../../dashboard/src/lib/install-return-context.ts";
import {
  appStateRank as appPageAppStateRank,
  openableScreens as appPageOpenableScreens,
} from "../../../../dashboard/src/lib/app-page.ts";
import {
  type AppState,
  appStateRank,
  openableScreens,
} from "../../../../dashboard/src/lib/app-screens.ts";
import { resolveInstallEntryTarget } from "../../../../dashboard/src/lib/install-route.ts";
import * as controlApi from "../../../../dashboard/src/lib/control-api.ts";
import * as controlApiCore from "../../../../dashboard/src/lib/control-api-core.ts";
import * as controlApiUsage from "../../../../dashboard/src/lib/control-api-usage.ts";
import * as controlApiNotifications from "../../../../dashboard/src/lib/control-api-notifications.ts";
import * as controlApiWrite from "../../../../dashboard/src/lib/control-api-write.ts";
import * as controlApiApps from "../../../../dashboard/src/lib/control-api-apps.ts";
import * as controlApiAppsRead from "../../../../dashboard/src/lib/control-api-apps-read.ts";
import * as controlApiAppView from "../../../../dashboard/src/lib/control-api-app-view.ts";
import * as controlApiInstalledApps from "../../../../dashboard/src/lib/control-api-installed-apps.ts";
import * as controlApiSourceRead from "../../../../dashboard/src/lib/control-api-source-read.ts";
import * as controlApiAppsTransfers from "../../../../dashboard/src/lib/control-api-apps-transfers.ts";
import * as controlApiAppsManage from "../../../../dashboard/src/lib/control-api-apps-manage.ts";
import * as controlApiConnections from "../../../../dashboard/src/lib/control-api-connections.ts";
import * as controlApiConnectionsRead from "../../../../dashboard/src/lib/control-api-connections-read.ts";
import * as controlApiConnectionsManage from "../../../../dashboard/src/lib/control-api-connections-manage.ts";
import * as controlApiRuns from "../../../../dashboard/src/lib/control-api-runs.ts";
import * as controlApiRunsRead from "../../../../dashboard/src/lib/control-api-runs-read.ts";
import * as controlApiRunsManage from "../../../../dashboard/src/lib/control-api-runs-manage.ts";
import * as controlApiInstall from "../../../../dashboard/src/lib/control-api-install.ts";

const here = dirname(fileURLToPath(import.meta.url));
const readLib = (name: string) =>
  readFileSync(resolve(here, "../../../../dashboard/src/lib", name), "utf8");

describe("Wave 7C bundle-splitting helpers and domain control-api parity", () => {
  test("app-url.ts keeps 100% behavioral parity with app-links.ts", () => {
    expect(appUrl.GIT_INSTALL_ENTRY).toBe("/new?entry=git");
    expect(appUrl.PROVIDER_CONNECTIONS_PATH).toBe("/connections");
    expect(returnContextConnectionsPath).toBe(appUrl.PROVIDER_CONNECTIONS_PATH);
    expect(appUrl.APP_PAGE_SECTIONS).toEqual(appLinks.APP_PAGE_SECTIONS);
    for (const id of ["cap_a", "cap a/b", "cap-1"]) {
      expect(appUrl.appPageHref(id)).toBe(appLinks.appPageHref(id));
      expect(appUrl.appPageHref(id, "settings")).toBe(appLinks.appPageHref(id, "settings"));
      expect(appUrl.uninstallConnectionsHref(id)).toBe(appLinks.uninstallConnectionsHref(id));
      expect(appUrl.matchesAppPagePath(`/apps/${encodeURIComponent(id)}`, id)).toBe(
        appLinks.matchesAppPagePath(`/apps/${encodeURIComponent(id)}`, id),
      );
    }
    for (const search of [
      "?uninstallApp=cap_a",
      "?uninstallApp=cap_a&other=1",
      "?uninstallApp=cap%20a%2Fb",
      "?uninstallApp=cap-1",
      "?uninstallApp=cap_a&uninstallApp=cap_b",
      "?other=1",
      "",
    ]) {
      expect(appUrl.uninstallReturnHref(search)).toBe(appLinks.uninstallReturnHref(search));
    }
    expect(appUrl.uninstallReturnHref("?uninstallApp=cap_a")).toBe("/apps/cap_a");
    expect(appUrl.uninstallReturnHref("?uninstallApp=cap%20a%2Fb")).toBeUndefined();
    expect(appUrl.uninstallReturnHref("?uninstallApp=cap_a&uninstallApp=cap_b")).toBeUndefined();
    for (const hash of ["", "#settings", "#history", "#unknown"]) {
      expect(appUrl.appPageSectionFromHash(hash)).toBe(appLinks.appPageSectionFromHash(hash));
    }
    for (const [pathname, search, hash] of [
      ["/apps/cap_a", "", "#settings"],
      ["/apps/cap_a", "?x=1", "#danger"],
      ["/workloads/cap_a/deploys", "", ""],
      ["/new", "?capsule=cap_a", ""],
      ["/new", "?capsule=cap_a&git=https%3A%2F%2Fgithub.com%2Fo%2Fr", ""],
    ] as const) {
      expect(appUrl.appPathForSignIn({ pathname, search, hash })).toBe(
        appLinks.appPathForSignIn({ pathname, search, hash }),
      );
      expect(appUrl.resolveLegacyAppUrl(pathname, search)).toBe(
        appLinks.resolveLegacyAppUrl(pathname, search),
      );
    }
    for (const [capsuleId, from, to, expected] of [
      [
        "cap_1",
        { pathname: "/apps/cap_1", search: "", hash: "" },
        { pathname: "/apps/cap_1", search: "", hash: "#settings" },
        true,
      ],
      [
        "cap_1",
        { pathname: "/apps/cap_1", search: "?from=list", hash: "#settings" },
        { pathname: "/apps/cap_1", search: "?from=list", hash: "#history" },
        true,
      ],
      [
        "cap_1",
        { pathname: "/apps/cap_1", search: "", hash: "#danger" },
        { pathname: "/apps/cap_1", search: "", hash: "" },
        true,
      ],
      [
        "cap_1",
        { pathname: "/apps/cap_1", search: "", hash: "#settings" },
        { pathname: "/apps/cap_1", search: "", hash: "#settings" },
        false,
      ],
      [
        "cap_1",
        { pathname: "/apps/cap_1", search: "", hash: "" },
        { pathname: "/apps/cap_2", search: "", hash: "#settings" },
        false,
      ],
      [
        "cap_1",
        { pathname: "/apps/cap_1", search: "", hash: "" },
        { pathname: "/apps/cap_1", search: "?x=1", hash: "#settings" },
        false,
      ],
      [
        "cap_1",
        { pathname: "/apps/cap_1", search: "", hash: "" },
        { pathname: "/apps/cap_1", search: "", hash: "#unknown" },
        false,
      ],
      [
        "cap_other",
        { pathname: "/apps/cap_1", search: "", hash: "" },
        { pathname: "/apps/cap_1", search: "", hash: "#settings" },
        false,
      ],
    ] as const) {
      const actual = appUrl.isSameAppPaneNavigation(capsuleId, from, to);
      expect(actual).toBe(expected);
      expect(actual).toBe(appLinks.isSameAppPaneNavigation(capsuleId, from, to));
    }
    expect(appUrl.legacyInstallLocatorCapsuleId("?capsule=cap_1")).toBe(
      appLinks.legacyInstallLocatorCapsuleId("?capsule=cap_1"),
    );
  });

  test("app-screens.ts openableScreens keeps 100% parity with app-page.ts", () => {
    const clients = {
      preferred: "native" as const,
      ios: {
        verified: true,
        trustedClientId: "example-ios",
        target: { host: "app.example.test" },
        name: "Example iOS",
        universalLink: "https://app.example.test/open",
        storeUrl: "https://apps.apple.com/app/id123456789",
      },
      android: {
        verified: false,
        package: "test.example.app",
        target: { package: "test.example.app", host: "app.example.test" },
        appLink: "https://app.example.test/open",
        storeUrl: "https://play.google.com/store/apps/details?id=test.example.app",
      },
    };
    const raw: readonly CapsuleAppScreen[] = [
      {
        interfaceId: "ifc_web",
        name: "web",
        title: "Web App",
        icon: { kind: "image", url: "https://cdn.example.test/icon.png" },
        url: "https://app.example.test",
        clients,
      },
      {
        interfaceId: "ifc_glyph",
        name: "admin",
        title: "Admin",
        icon: { kind: "glyph", glyph: "★" },
        url: "http://localhost:3000/dash",
      },
      {
        interfaceId: "ifc_minimal",
        name: "minimal",
        url: "https://minimal.example.test/view",
      },
      {
        interfaceId: "ifc_js",
        name: "js",
        title: "Bad JS",
        url: "javascript:alert(1)",
      },
      {
        interfaceId: "ifc_data",
        name: "data",
        url: "data:text/html,<script>alert(1)</script>",
      },
      {
        interfaceId: "ifc_rel",
        name: "rel",
        url: "/relative/screen",
      },
      {
        interfaceId: "ifc_crlf",
        name: "crlf",
        url: "https://app.example.test/\r\nSet-Cookie: a=b",
      },
      {
        interfaceId: "ifc_empty",
        name: "empty",
        url: "   ",
      },
      {
        interfaceId: "ifc_malformed",
        name: "malformed",
        url: "https://[invalid",
      },
    ];
    const actual = openableScreens(raw);
    expect(actual).toEqual(appPageOpenableScreens(raw));
    expect(actual).toEqual([
      {
        name: "Web App",
        icon: "https://cdn.example.test/icon.png",
        url: "https://app.example.test",
        interfaceId: "ifc_web",
        clients,
      },
      {
        name: "Admin",
        icon: "★",
        url: "http://localhost:3000/dash",
        interfaceId: "ifc_glyph",
      },
      {
        url: "https://minimal.example.test/view",
        interfaceId: "ifc_minimal",
      },
    ]);
    expect(openableScreens([])).toEqual([]);
  });

  test("lib/install-route.ts resolves /install handoff, Store hash, and plain passthrough routes", () => {
    expect(
      resolveInstallEntryTarget({
        search: "?git=https%3A%2F%2Fgithub.com%2Fo%2Fr",
        hash: "",
      }),
    ).toBe("/new?git=https%3A%2F%2Fgithub.com%2Fo%2Fr");

    expect(
      resolveInstallEntryTarget({
        search: "?git=https%3A%2F%2Fgithub.com%2Fo%2Fr",
        hash: "#tcsBase=https%3A%2F%2Fstore.example.test&tcsListing=tako%2Fapp",
      }),
    ).toBe("/new?git=https%3A%2F%2Fgithub.com%2Fo%2Fr&entry=git&tcsBase=https%3A%2F%2Fstore.example.test&tcsListing=tako%2Fapp");

    expect(
      resolveInstallEntryTarget({
        search: "?tcsBase=https%3A%2F%2Fstore.example.test&tcsListing=tako%2Fapp",
        hash: "#install",
      }),
    ).toBe("/new?tcsBase=https%3A%2F%2Fstore.example.test&tcsListing=tako%2Fapp");
  });

  test("control-api.ts re-exports every runtime symbol from its 5 domain modules and preserves all 7 notifyConnectionMutated hooks", () => {
    const internalOnly = new Set([
      "applyRunTypeForReview",
      "appsReadCache",
      "BASE",
      "buildCapsuleRunsPath",
      "clientRejectionOnDeadline",
      "decodeSourceEnvelope",
      "fetchAllPages",
      "getAppOwnershipCached",
      "getAppOwnershipEpoch",
      "isAbortError",
      "isCapsuleResponse",
      "isMutationOutcomeUnknown",
      "isNonEmptyString",
      "isRecord",
      "legacyWorkspaceFor404",
      "listOwnershipTransfers",
      "normalizeAppsRouteError",
      "normalizedWorkspaceId",
      "parseCapsuleRunPage",
      "query",
      "readCachedAppsPage",
      "retryTransientControlRead",
      "setAppOwnershipResolved",
      "submitBoundedControlWrite",
      "withAppReadScope",
      "withAppReadSignal",
    ]);

    for (const [label, mod] of [
      ["core", controlApiCore],
      ["usage", controlApiUsage],
      ["notifications", controlApiNotifications],
      ["write", controlApiWrite],
      ["apps", controlApiApps],
      ["apps-read", controlApiAppsRead],
      ["apps-view", controlApiAppView],
      ["apps-installed", controlApiInstalledApps],
      ["source-read", controlApiSourceRead],
      ["apps-transfers", controlApiAppsTransfers],
      ["apps-manage", controlApiAppsManage],
      ["connections", controlApiConnections],
      ["connections-read", controlApiConnectionsRead],
      ["connections-manage", controlApiConnectionsManage],
      ["runs", controlApiRuns],
      ["runs-read", controlApiRunsRead],
      ["runs-manage", controlApiRunsManage],
      ["install", controlApiInstall],
    ] as const) {
      for (const [key, value] of Object.entries(mod)) {
        if (internalOnly.has(key)) continue;
        expect(
          (controlApi as Record<string, unknown>)[key],
          `control-api.ts must re-export ${label}.${key}`,
        ).toBe(value);
        if (label.startsWith("apps-")) {
          expect(
            (controlApiApps as Record<string, unknown>)[key],
            `control-api-apps.ts must re-export ${label}.${key}`,
          ).toBe(value);
        }
      }
    }

    const connectionsManageSource = readLib("control-api-connections-manage.ts");
    const writeFns = [
      "createConnection",
      "createSourceHttpsTokenConnection",
      "testConnection",
      "revokeConnection",
      "startConnectionOAuth",
      "startTakoformV1DirectLogin",
      "pollTakoformV1DirectLogin",
    ] as const;
    for (const fn of writeFns) {
      const start = connectionsManageSource.indexOf(`export async function ${fn}(`);
      expect(start, `expected ${fn} in control-api-connections-manage.ts`).toBeGreaterThan(-1);
      const nextExport = connectionsManageSource.indexOf("\nexport ", start + 1);
      const body = connectionsManageSource.slice(start, nextExport === -1 ? undefined : nextExport);
      expect(body, `${fn} must call notifyConnectionMutated()`).toContain("notifyConnectionMutated()");
    }

    // Core, usage, notifications, write, transfers, connections, and runs remain free of runtime takosumi-contract imports.
    for (const name of [
      "control-api-core.ts",
      "control-api-usage.ts",
      "control-api-notifications.ts",
      "control-api-write.ts",
      "control-api-apps-transfers.ts",
      "control-api-connections.ts",
      "control-api-connections-read.ts",
      "control-api-connections-manage.ts",
      "control-api-runs.ts",
      "control-api-runs-read.ts",
      "control-api-runs-manage.ts",
    ]) {
      expect(readLib(name)).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"takosumi-contract/mu);
    }
  });

  test("Wave 9C keeps Home and Vite config free of accidental management/handoff/dead-code pulls", () => {
    const homeApps = readLib("home-apps.ts");
    const appList = readFileSync(
      resolve(here, "../../../../dashboard/src/views/apps/AppListView.tsx"),
      "utf8",
    );
    const transfers = readFileSync(
      resolve(here, "../../../../dashboard/src/views/apps/IncomingOwnershipTransfers.tsx"),
      "utf8",
    );
    const viteConfig = readFileSync(
      resolve(here, "../../../../dashboard/vite.config.ts"),
      "utf8",
    );

    expect(homeApps).toContain('from "./control-api-app-view.ts"');
    expect(homeApps).not.toContain('from "./control-api-apps.ts"');
    expect(homeApps).not.toContain('control-api-apps-read.ts');
    expect(transfers).toContain('from "../../lib/control-api-apps-transfers.ts"');
    expect(transfers).not.toContain('from "../../lib/app-page.ts"');
    expect(appList).toContain('import { appPageHref, PROVIDER_CONNECTIONS_PATH } from "../../lib/app-url.ts";');
    expect(appList).not.toContain("install-return-context.ts");
    expect(viteConfig).toContain('name: "control-api-apps-read"');
    expect(viteConfig).toContain('name: "control-api-apps-transfers"');
    expect(viteConfig).toContain('name: "control-api-apps-manage"');
    // LogoMark folds into universal `startup` (never signed-in `shell-tools`) so public /sign-in and /legal/* stay isolated.
    const shellToolsGroup = viteConfig.slice(
      viteConfig.indexOf('name: "shell-tools"'),
      viteConfig.indexOf('name: "error-copy"'),
    );
    expect(shellToolsGroup).not.toContain("LogoMark");
  });

  test("ConnectionsView preloads ConnectionCreateForm on header Add connection intent", () => {
    const view = readFileSync(
      resolve(here, "../../../../dashboard/src/views/workspace/ConnectionsView.tsx"),
      "utf8",
    );
    expect(view).toContain("preloadConnectionCreateForm");
    expect(view).toContain("onPointerEnter={preloadConnectionCreateForm}");
    expect(view).toContain("onFocus={preloadConnectionCreateForm}");
    expect(view).toContain("onTouchStart={preloadConnectionCreateForm}");
  });

  test("Wave 10B splits auth-panel.css from shell.css and removes app-page/app-links drag from Home and ShellLayout", () => {
    const readSrc = (rel: string) =>
      readFileSync(resolve(here, "../../../../dashboard/src", rel), "utf8");

    // 1. appStateRank parity between zero-dep app-screens.ts and app-page.ts re-export.
    const states: readonly AppState[] = [
      "needs_attention",
      "update_available",
      "installing",
      "uninstalling",
      "stopped",
      "ready",
    ];
    expect(appPageAppStateRank).toBe(appStateRank);
    expect(states.map((state) => appStateRank(state))).toEqual([0, 1, 2, 3, 4, 5]);
    for (const state of states) {
      expect(appStateRank(state)).toBe(appPageAppStateRank(state));
    }
    const homeLauncher = readLib("home-launcher.ts");
    expect(homeLauncher).toContain('import { type AppState, appStateRank, removalPending } from "./app-screens.ts";');
    expect(homeLauncher).not.toContain("./app-page.ts");

    // 2. appPathForSignIn parity between zero-dep app-url.ts and app-links.ts re-export.
    expect(appLinks.appPathForSignIn).toBe(appUrl.appPathForSignIn);
    expect(readLib("app-url.ts")).not.toMatch(/^\s*import\s/mu);
    for (const loc of [
      { pathname: "/apps/cap_1", search: "", hash: "#settings" },
      { pathname: "/Apps/cap_1/", search: "?from=list", hash: "#danger" },
      { pathname: "/apps/cap_1", search: "", hash: "#unknown" },
      { pathname: "/apps/cap_1/extra", search: "", hash: "#settings" },
      { pathname: "/new", search: "?entry=git", hash: "#settings" },
      { pathname: "/", search: "", hash: "" },
    ] as const) {
      expect(appUrl.appPathForSignIn(loc)).toBe(appLinks.appPathForSignIn(loc));
    }
    const authGuard = readSrc("views/account/components/auth/AuthGuard.tsx");
    const accountHttp = readSrc("views/account/lib/http.ts");
    expect(authGuard).toContain('import { appPathForSignIn } from "../../../../lib/app-url.ts";');
    expect(authGuard).not.toContain("app-links.ts");
    expect(accountHttp).toContain('import { appPathForSignIn } from "../../../lib/app-url.ts";');
    expect(accountHttp).not.toContain("app-links.ts");

    // 3. auth-panel.css / shell.css and sign-in.css / password-auth.css splits.
    const authPanelCss = readSrc("styles/auth-panel.css");
    const shellCss = readSrc("styles/shell.css");
    const signInCss = readSrc("styles/sign-in.css");
    const passwordAuthCss = readSrc("styles/password-auth.css");
    const appShell = readSrc("views/account/components/shell/AppShell.tsx");

    expect(authPanelCss).toContain(".auth-page {");
    expect(authPanelCss).not.toContain(".auth-flow {");
    expect(authPanelCss).not.toContain(".auth-loading {");
    expect(authPanelCss).toContain(".sign-in-panel {");
    expect(authPanelCss).not.toContain(".sign-in-btn {");
    expect(authPanelCss).toContain(".sign-in-error {");
    expect(signInCss).toContain(".auth-flow {");
    expect(signInCss).toContain(".sign-in-btn {");
    expect(shellCss).not.toContain(".auth-flow {");
    expect(shellCss).toContain(".auth-loading {");
    expect(shellCss).not.toContain(".sign-in-panel {");
    expect(shellCss).not.toContain(".sign-in-btn {");
    expect(shellCss).not.toContain(".sign-in-error {");
    expect(shellCss).toContain(".app-shell-content .auth-page {");
    expect(signInCss).toContain(".sign-in-checking {");
    expect(signInCss).toContain('.sign-in-title[tabindex="-1"]:focus-visible');
    expect(passwordAuthCss).not.toContain(".sign-in-checking");
    expect(passwordAuthCss).not.toContain(".sign-in-title");
    expect(appShell).toContain('import "../../../../styles/auth-panel.css";');
    expect(appShell).toContain('import "../../../../styles/shell.css";');
  });

  test("Wave 11C decouples UserMenu from eager notifications.ts and open-routing from git-plan-reconcile", async () => {
    const readSrc = (rel: string) =>
      readFileSync(resolve(here, "../../../../dashboard/src", rel), "utf8");
    const liveAttentionMod = await import("../../../../dashboard/src/lib/live-attention.ts");
    const notificationsMod = await import("../../../../dashboard/src/lib/notifications.ts");
    const { runControlSessionResets } = await import(
      "../../../../dashboard/src/lib/control-session-bridge.ts"
    );
    const safeLinkContract = await import("../../../../contract/safe-link.ts");
    const contractRoot = await import("../../../../contract/index.ts");
    const interfaceDisplayContract = await import("../../../../contract/interface-display.ts");

    // 1. live-attention.ts stays free of notifications.ts/control-api imports and resets with session bridge.
    const liveAttentionSource = readLib("live-attention.ts");
    expect(liveAttentionSource).not.toMatch(/from\s+"[^"]*notifications\.ts"/u);
    expect(liveAttentionSource).not.toMatch(/from\s+"[^"]*control-api/u);
    expect(notificationsMod.liveAttentionBadgeCount).toBe(
      liveAttentionMod.liveAttentionBadgeCount,
    );
    expect(notificationsMod.syncLiveNeedsAttentionAppsCount).toBe(
      liveAttentionMod.syncLiveNeedsAttentionAppsCount,
    );
    try {
      liveAttentionMod.syncLiveNeedsAttentionAppsCount(3);
      expect(liveAttentionMod.liveAttentionBadgeCount()).toBe(3);
      runControlSessionResets();
      expect(liveAttentionMod.liveAttentionBadgeCount()).toBeUndefined();
    } finally {
      liveAttentionMod.clearLiveAttention();
    }

    // 2. UserMenu lazy-loads UserMenuPopover, which reads live-attention.ts and lazy-loads notifications.ts.
    const userMenuSource = readSrc("views/account/components/auth/UserMenu.tsx");
    const userMenuPopoverSource = readSrc("views/account/components/auth/UserMenuPopover.tsx");
    expect(userMenuSource).not.toContain("notifications.ts");
    expect(userMenuSource).toContain('import("./UserMenuPopover.tsx")');
    expect(userMenuPopoverSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/\.\.\/lib\/notifications\.ts"/mu,
    );
    expect(userMenuPopoverSource).toContain(
      'import { liveAttentionBadgeCount } from "../../../../lib/live-attention.ts";',
    );
    expect(userMenuPopoverSource).toContain('import("../../../../lib/notifications.ts")');
    const appListSource = readSrc("views/apps/AppListView.tsx");
    expect(appListSource).not.toMatch(/from\s+"[^"]*notifications\.ts"/u);
    expect(appListSource).toContain(
      'import { syncLiveNeedsAttentionAppsCount } from "../../lib/live-attention.ts";',
    );

    // 3. hasCredentialQueryParams lives in zero-dep contract/credential-query.ts and is re-exported by safe-link & contract root.
    const safeLinkSource = readFileSync(
      resolve(here, "../../../../contract/safe-link.ts"),
      "utf8",
    );
    const credentialQuerySource = readFileSync(
      resolve(here, "../../../../contract/credential-query.ts"),
      "utf8",
    );
    const contractIndexSource = readFileSync(
      resolve(here, "../../../../contract/index.ts"),
      "utf8",
    );
    expect(safeLinkSource).not.toMatch(/^\s*import\s/mu);
    expect(credentialQuerySource).not.toMatch(/^\s*import\s/mu);
    expect(contractRoot.hasCredentialQueryParams).toBe(
      safeLinkContract.hasCredentialQueryParams,
    );
    expect(interfaceDisplayContract.hasCredentialQueryParams).toBe(
      safeLinkContract.hasCredentialQueryParams,
    );
    expect(contractIndexSource).toContain(
      'export { hasCredentialQueryParams } from "./credential-query.ts";',
    );
    expect(contractIndexSource).toContain(
      'export { isSafeLinkHref } from "./safe-link.ts";',
    );
    expect(contractIndexSource).not.toContain('export * from "./interface-display.ts";');
    for (const query of [
      "token=abc",
      "client_secret=xyz",
      "X-Amz-Signature=sig",
      "token=",
      "tab=apps&page=2",
    ]) {
      const params = new URLSearchParams(query);
      expect(safeLinkContract.hasCredentialQueryParams(params)).toBe(
        interfaceDisplayContract.hasCredentialQueryParams(params),
      );
    }

    // 4. Vite config co-locates live-attention in shell-tools and oauth-return-to in hosted-login.
    const viteConfig = readFileSync(
      resolve(here, "../../../../dashboard/vite.config.ts"),
      "utf8",
    );
    expect(viteConfig).toContain("live-attention");
    expect(viteConfig).toContain("oauth-return-to");
  });
});
