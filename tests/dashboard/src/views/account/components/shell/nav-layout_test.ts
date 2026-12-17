import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { en } from "../../../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../../../dashboard/src/i18n/ja.ts";
import {
  CHOOSE_STORE_CONFIGURATION_PARAM,
  withInstallAttempt,
} from "../../../../../../../dashboard/src/views/new/install-attempt-url.ts";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) =>
  readFileSync(
    resolve(here, "../../../../../../../dashboard/src", rel),
    "utf8",
  );

const appShellSource = read("views/account/components/shell/AppShell.tsx");
const shellLayoutSource = read(
  "views/account/components/shell/ShellLayout.tsx",
);
const navSource = read("views/account/components/shell/nav.ts");
const sidebarSource = read("views/account/components/shell/Sidebar.tsx");
const mobileTabsSource = read("views/account/components/shell/MobileTabs.tsx");
const topBarSource = read("views/account/components/shell/TopBar.tsx");
const userMenuSource = read("views/account/components/auth/UserMenu.tsx");
const userMenuPopoverSource = read(
  "views/account/components/auth/UserMenuPopover.tsx",
);
const userMenuPopoverCssSource = read(
  "views/account/components/auth/UserMenuPopover.css",
);
const runtimeCapabilitiesSource = read("lib/runtime-capabilities.ts");
const indexSource = read("index.tsx");
const shellCssSource = read("styles/shell.css");

describe("dashboard shell navigation layout", () => {
  test("composes one product header and mobile tabs around the content", () => {
    expect(topBarSource).toContain("import PrimaryNavigation");
    expect(appShellSource).toContain("import MobileTabs");
    expect(topBarSource).toContain("<PrimaryNavigation />");
    expect(appShellSource.match(/<MobileTabs\b/gu)).toHaveLength(1);
    expect(appShellSource).toContain('class="app-shell-main"');
    expect(appShellSource).toContain('class="app-shell-content"');
    expect(appShellSource).toContain('<footer class="app-shell-footer">');
    expect(appShellSource).toContain('<nav class="app-shell-footer-links" aria-label={t("legal.policiesNav")}>');
    expect(shellCssSource).toContain(".sidebar");
    expect(shellCssSource).toContain(".mobile-tabs");
    expect(appShellSource.match(/<TopBar\b/gu)).toHaveLength(1);
  });

  test("keeps focus within account sections and announces prefix-active navigation", () => {
    // An app's sections are fragments (`/apps/:id#settings`): the pathname,
    // and so the focus key, stays the same while moving between them.
    expect(appShellSource).not.toContain('segments[0] === "workloads"');
    expect(appShellSource).toContain('if (segments[0] === "account") return "account";');
    expect(appShellSource).toContain(
      'if (segments[0] === "new") return installPageIdentity(location.pathname, location.search);',
    );
    expect(appShellSource).not.toContain("install-attempt-url");
    expect(appShellSource).not.toContain('from "../../../new/install-route.ts"');
    expect(appShellSource).toContain("return location.pathname;");
    expect(sidebarSource).toMatch(
      /aria-current=\{\s*isNavActive\(loc\.pathname, item\) \? "page" : undefined/,
    );
    expect(mobileTabsSource).toContain(
      'aria-current={isNavActive(loc.pathname, tab) ? "page" : undefined}',
    );

    // AppShell implements installPageIdentity locally without importing /new
    // modules, and must strip the exact same parameters as install-attempt-url.
    expect(appShellSource).toContain(`"${CHOOSE_STORE_CONFIGURATION_PARAM}"`);
    expect(withInstallAttempt("?installPlan=gip_0123456789abcdef", undefined)).toBe("");
    expect(appShellSource).toContain('"installPlan"');

    const fnStart = appShellSource.indexOf("const INSTALL_ATTEMPT_PARAM =");
    const fnEnd = appShellSource.indexOf("export default function AppShell");
    const appShellIdentity = new Function(
      `${new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(appShellSource.slice(fnStart, fnEnd))}\nreturn installPageIdentity;`,
    )() as (pathname: string, search: string) => string;

    // Distinct /new screens (Store, listing detail, Git entry) get distinct
    // focus identities, while in-place attempt and configuration queries keep
    // the same identity so focus stays in place.
    const referenceIdentity = (pathname: string, search: string) => {
      const params = new URLSearchParams(search);
      params.delete(CHOOSE_STORE_CONFIGURATION_PARAM);
      return `${pathname}${withInstallAttempt(params.toString(), undefined)}`;
    };
    const cases = [
      ["/new", ""],
      ["/new", "?tcsBase=https%3A%2F%2Fstore.example&tcsListing=app-1"],
      ["/new", "?tcsBase=https%3A%2F%2Fstore.example&tcsListing=app-1&installPlan=gip_0123456789abcdef"],
      ["/new", "?tcsBase=https%3A%2F%2Fstore.example&tcsListing=app-1&chooseConfiguration=1"],
      ["/new", "?tcsBase=https%3A%2F%2Fstore.example&tcsListing=app-1&installPlan=gip_0123456789abcdef&chooseConfiguration=1"],
      ["/new", "?installPlan=gip_0123456789abcdef"],
      ["/new", "?entry=git"],
    ] as const;
    for (const [pathname, search] of cases) {
      expect(appShellIdentity(pathname, search)).toBe(referenceIdentity(pathname, search));
    }
    const store = appShellIdentity("/new", "");
    const listing = appShellIdentity("/new", "?tcsBase=https%3A%2F%2Fstore.example&tcsListing=app-1");
    const listingWithAttempt = appShellIdentity(
      "/new",
      "?tcsBase=https%3A%2F%2Fstore.example&tcsListing=app-1&installPlan=gip_0123456789abcdef",
    );
    const listingWithConfig = appShellIdentity(
      "/new",
      "?tcsBase=https%3A%2F%2Fstore.example&tcsListing=app-1&chooseConfiguration=1",
    );
    const gitEntry = appShellIdentity("/new", "?entry=git");
    expect(store).not.toBe(listing);
    expect(store).not.toBe(gitEntry);
    expect(listing).not.toBe(gitEntry);
    expect(listingWithAttempt).toBe(listing);
    expect(listingWithConfig).toBe(listing);
  });

  test("the chrome is a route-level layout, not a per-view wrapper", () => {
    expect(shellLayoutSource).toContain("AuthGuard");
    expect(shellLayoutSource).toMatch(
      /<AppShell\b[^>]*>\s*\{props\.children\}\s*<\/AppShell>/u,
    );
    expect(indexSource).toContain("<Route component={ReadyShellLayout}>");
    expect(indexSource).toMatch(/<RuntimeDiscovery\b[^>]*><ShellLayout \{\.\.\.props\} \/><\/RuntimeDiscovery>/u);
    for (const rel of [
      "views/apps/AppListView.tsx",
      "views/new/InstallView.tsx",
      "views/runs/RunView.tsx",
      "views/account/AccountView.tsx",
      "views/workspace/ConnectionsView.tsx",
    ]) {
      expect(read(rel)).not.toContain("AppShell");
    }
  });

  test("the primary nav is home / store / connections / account", () => {
    const primary = navSource.slice(
      navSource.indexOf("export const PRIMARY_NAV"),
      navSource.indexOf("export function isNavActive"),
    );
    const hrefs = [...primary.matchAll(/href: "([^"]+)"/gu)].map((m) => m[1]);
    expect(hrefs).toEqual(["/", "/new", "/connections", "/account"]);
    expect(primary).toContain('labelKey: "nav.home"');
    expect(primary).toContain('labelKey: "nav.store"');
    expect(primary).toContain('labelKey: "nav.account"');
    // An app's page and its run details keep ホーム selected.
    expect(primary).toContain('alsoActiveOn: ["/apps", "/runs", "/run-groups"]');
    // Nothing else is a destination: no settings hub or manage catalog.
    expect(navSource).not.toContain("MANAGE_DESTINATIONS");
    expect(navSource).not.toContain('"/settings');
    expect(navSource).not.toContain("/advanced");
    // Sidebar and mobile tabs render the shared model — no hard-coded hrefs.
    expect(sidebarSource).toContain("PRIMARY_NAV");
    expect(sidebarSource).not.toContain('href: "/');
    expect(mobileTabsSource).toContain("PRIMARY_NAV");
    expect(mobileTabsSource).not.toContain('href: "/');
    expect(ja["nav.home"]).toBe("ホーム");
    expect(ja["nav.store"]).toBe("ストア");
    const connections = read("views/workspace/ConnectionsView.tsx");
    expect(connections).toContain("<PageHeader");
    expect(connections).toContain('title={t("nav.connections")}');
    expect(connections).toContain("<ConnectionsTab");
    expect(connections).not.toContain("Navigate");
    expect(ja["nav.connections"]).toBe("接続");
    expect(ja["nav.account"]).toBe("アカウント");
    expect(en["nav.account"]).toBe("Account");
  });

  test("browse and install are ONE page: /new is the store tab, /store only redirects", () => {
    expect(indexSource).toContain('<Route path="/new" component={NewRoute} preload={preloadNewRoute} />');
    expect(indexSource).toContain("<InstallView />");
    expect(indexSource).not.toContain("StoreView");
    expect(indexSource).toContain('path="/store"');
    expect(indexSource).toContain('<RedirectWithQuery to="/new" />');
    expect(indexSource).toContain('path="/install"');
    const storeBrowserHosts = [
      "views/new/StorePage.tsx",
      "views/apps/AppListView.tsx",
      "views/account/AccountView.tsx",
    ].filter((rel) => read(rel).includes("<StoreBrowser"));
    expect(storeBrowserHosts).toEqual(["views/new/StorePage.tsx"]);
    expect(read("views/new/InstallView.tsx")).toContain('import("./StorePage.tsx")');
  });

  test("mobile bottom bar mirrors the sidebar with an icon and a short label", () => {
    expect(mobileTabsSource).toContain("<tab.icon size={22} aria-hidden=\"true\" />");
    expect(mobileTabsSource).toContain('<span class="mobile-tab-label">{t(tab.labelKey)}</span>');
    expect(shellCssSource).toContain(".mobile-tab-label");
    expect(shellCssSource).toContain(
      "grid-template-columns: repeat(auto-fit, minmax(56px, 1fr));",
    );
  });

  test("top bar keeps one quiet menu trigger beside the workspace selector", () => {
    expect(topBarSource).not.toContain('href="/new"');
    expect(topBarSource).not.toContain('href="/notifications"');
    expect(topBarSource).not.toContain("refreshNotificationFeed");
    expect(topBarSource).not.toContain("refreshWorkspaceNotificationFeed");
    expect(topBarSource).toContain("<UserMenu />");
    expect(topBarSource).toContain("WorkspaceSwitcher");
    expect(userMenuSource).toContain('t("shell.menu")');
    expect(userMenuSource).toContain('import("./UserMenuPopover.tsx")');
    expect(userMenuPopoverSource).toContain('href="/notifications"');
    expect(userMenuSource).not.toContain("topbar-avatar");
    expect(userMenuPopoverCssSource).toContain("overflow-y: auto");
    const switcher = read("views/account/components/shell/WorkspaceSwitcher.tsx");
    expect(switcher).toContain("!await appOwnershipAvailable(undefined, { probeOnly: !browsesApps })");
    expect(switcher).toContain("legacy() === true");
    expect(sidebarSource).not.toContain("WorkspaceSwitcher");
    expect(topBarSource).not.toContain("Wordmark");
  });

  test("the menu matches the nav: notifications, account, docs, display, sign-out last", () => {
    expect(userMenuPopoverSource).toContain('href="/account"');
    expect(userMenuPopoverSource).not.toContain('href="/runs"');
    expect(userMenuPopoverSource).not.toContain('href="/settings');
    expect(userMenuPopoverSource).not.toContain('href="/connections"');
    expect(userMenuPopoverSource).not.toContain('href="/advanced');
    expect(userMenuSource).toContain("aria-controls={open() ? menuId : undefined}");
    expect(userMenuSource).toContain("onFocusOut={");
    // Sign-out is the last, plain item.
    expect(userMenuPopoverSource).not.toContain("user-menu-danger");
    expect(userMenuPopoverSource.lastIndexOf("onClick={signOut}")).toBeGreaterThan(
      userMenuPopoverSource.lastIndexOf('t("shell.theme")'),
    );
    // Docs stay host-relative on the standalone dashboard.
    expect(userMenuPopoverSource).toContain("dashboardDocsHref");
    expect(runtimeCapabilitiesSource).toContain(
      'isTakosEmbeddedRuntime() ? "https://docs.takos.jp" : "/docs/"',
    );
    expect(userMenuPopoverSource).not.toContain("app.takosumi.com");
    expect(userMenuPopoverSource).not.toContain("WorkspaceSwitcher");
    expect(userMenuSource).not.toContain("aria-haspopup");
    expect(userMenuPopoverSource).toContain("onSessionChange");
    expect(userMenuSource).not.toContain("notifications.ts");
    expect(userMenuPopoverSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/\.\.\/lib\/notifications\.ts"/mu,
    );
    expect(userMenuPopoverSource).toContain('import("../../../../lib/notifications.ts")');
    expect(userMenuPopoverSource).toContain('from "../../../../lib/live-attention.ts"');
  });

  test("operator extension pages are listed on アカウント without Cloud code in OSS", () => {
    const profile = read("views/account/sections/ProfileSection.tsx");
    expect(profile).toContain("loadPlatformContributions");
    expect(profile).toContain('"navigation.manage"');
    expect(profile).toContain('rel="external"');
    expect(navSource).not.toContain('href: "/cloud"');
    expect(indexSource).not.toContain("CloudResourcesView");
  });
});
