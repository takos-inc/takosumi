/* @refresh reload */
import { type Component, lazy, onCleanup, onMount, untrack } from "solid-js";
import { Dynamic, render } from "solid-js/web";
import {
  Navigate,
  Route,
  Router,
  type RouteSectionProps,
  type RoutePreloadFuncArgs,
  useLocation,
  useParams,
} from "@solidjs/router";
import { createEntryPreloader, routeModule } from "./lib/route-module.ts";
import { isAppLaunchEntry, SHELL_ENTRY_PATH } from "./lib/shell-entry.ts";
import { AppManagePage } from "./views/app/lazy-management.ts";
import { installStaleAssetReload } from "./lib/chunk-reload.ts";
import {
  hasPlatformExtensionCapability,
  initializeTakosumiRuntimeCapabilities,
} from "./lib/runtime-capabilities.ts";
import {
  ensurePageMessages,
  initializeI18n,
  type PageMessageScope,
  setPageMessageLocation,
  withPageMessageScope,
} from "./i18n/index.ts";
import ErrorBoundary from "./components/ErrorBoundary.tsx";
import { retainBootStatus, StartupFailure } from "./components/StartupStatus.tsx";
import RuntimeDiscovery from "./components/RuntimeDiscovery.tsx";
import "./lib/theme.ts";

// System fonts keep Japanese and Latin UI text consistent and avoid a font
// download/layout swap before the first interaction. See styles/tokens.css.

// Takosumi dashboard design system:
//   tokens (app palette) → base (reset/body/a11y) → components
//   (shared + ui/* classes) → auth-panel (public/recovery framing) → views (per-view rules).
// Imported once here so the tokens and auth-panel framing are present on the
// public `/sign-in` screens that render before any AppShell-wrapped screen
// mounts. Signed-in chrome (`shell.css`) loads with `AppShell.tsx`.
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/auth-panel.css";
import "./styles/views.css";

installStaleAssetReload();

// Public and Home/Store entries start with small slices. Other routes load
// their domain dictionary slice(s) alongside their code, before rendering.
function page<T extends Component>(
  load: () => Promise<{ default: T }>,
  scope: PageMessageScope,
) {
  return lazy(routeModule(load, () => ensurePageMessages(scope)));
}

// --- auth (public) ----------------------------------------------------------
const SignInView = page(() => import("./views/auth/SignInView.tsx"), "public");
const SignInCallbackView = page(
  () => import("./views/auth/SignInCallbackView.tsx"),
  "public",
);
const LegalView = page(() => import("./views/legal/LegalView.tsx"), "public");
const NotFoundView = page(() => import("./views/NotFoundView.tsx"), "public");

// --- Signed-in surface ---------------------------------------------------------
// Every authenticated screen nests under ShellLayout (AuthGuard + AppShell) —
// views no longer wrap themselves in the chrome. The primary destinations are
// the primary destinations in views/account/components/shell/nav.ts.
const ShellLayout = lazy(
  routeModule(
    () => import("./views/account/components/shell/ShellLayout.tsx"),
    () => ensurePageMessages("home"),
  ),
);
const AppListView = lazy(routeModule(() => import("./views/apps/AppListView.tsx")));
const AppManagement = lazy(routeModule(() => import("./views/app/AppPage.tsx")));
const AppShortcut = lazy(routeModule(() => import("./views/app/AppLaunch.tsx")));
const InstallView = lazy(
  routeModule(async () => {
    const [mod] = await Promise.all([
      import("./views/new/InstallView.tsx"),
      import("./views/new/StorePage.tsx"),
    ]);
    return mod;
  }),
);
const InstallDetailView = page(() => import("./views/new/InstallView.tsx"), "install");
const RunView = page(() => import("./views/runs/RunView.tsx"), "runs");
const RunGroupView = page(() => import("./views/runs/RunGroupView.tsx"), "runs");
const NotificationsView = page(
  () => import("./views/notifications/NotificationsView.tsx"),
  "notifications",
);
const ConnectionsView = page(
  () => import("./views/workspace/ConnectionsView.tsx"),
  "connections",
);
const AccountView = page(async () => {
  const account = await import("./views/account/AccountView.tsx");
  if (window.location.pathname === entryPath && document.visibilityState === "visible") {
    account.preloadAccountSection(entryPath);
  }
  return account;
}, "account");

// A shortcut only needs the verified launch target. Keep management code,
// styles and the full dictionary out of its startup and intent preloads.
function appScreen(location: Pick<Location, "pathname" | "search">) {
  return isAppLaunchEntry(location) ? AppShortcut : AppManagement;
}
function preloadAppPage({ location, intent }: RoutePreloadFuncArgs) {
  const screen = appScreen(location);
  void screen.preload().catch(() => {});
  // On a cold start reserve the network for the session and small entry.
  // In-app intent can already warm the entry and the full view at once.
  if (screen === AppManagement && intent !== "initial") {
    void withPageMessageScope("app-overview", () => AppManagePage.preload()).catch(() => {});
  }
}
function AppPage() {
  const location = useLocation();
  return <Dynamic component={appScreen(location)} />;
}

// --- redirects ---------------------------------------------------------------

/**
 * These paths are owned by the Accounts/OIDC server handler, not the dashboard
 * SPA. If a stale tab or cached shell routes them through Solid, force a real
 * document navigation so the worker can return the proper 302/JSON response.
 */
function ServerOwnedRouteReload() {
  onMount(() => {
    const key = "takosumi.dashboard.server-route-reload@v1";
    const href = window.location.href;
    if (sessionStorage.getItem(key) === href) {
      sessionStorage.removeItem(key);
      return;
    }
    sessionStorage.setItem(key, href);
    window.location.replace(href);
  });
  return null;
}

/** Redirect preserving the query string (the external install link's
 * `/install?git=…` prefill and a provider OAuth helper callback's
 * `/connections?connected=1` both carry load-bearing params). */
function RedirectWithQuery(props: { readonly to: string }) {
  const loc = useLocation();
  return <Navigate href={`${props.to}${loc.search}`} />;
}

const InstallEntryRoute = lazy(
  routeModule(async () => {
    const { resolveInstallEntryTarget } = await import("./lib/install-route.ts");
    return {
      default: function InstallEntryRouteInner() {
        const location = useLocation();
        return <Navigate href={resolveInstallEntryTarget(location)} />;
      },
    };
  }),
);

/**
 * Older app-page paths (`/workloads/:id[/:tab]`, `/services/…`,
 * `/capsules/…`, `/apps/:id/:tab`) -> the canonical `/apps/:id`, with the old
 * tab as the section fragment the page scrolls to.
 */
const RedirectLegacyAppPage = lazy(
  routeModule(async () => {
    const { resolveLegacyAppUrl } = await import("./lib/app-url.ts");
    return {
      default: function RedirectLegacyAppPageInner() {
        const location = useLocation();
        return <Navigate href={resolveLegacyAppUrl(location.pathname) ?? "/"} />;
      },
    };
  }),
);

const LegacyNewRoute = lazy(
  routeModule(async () => {
    const { resolveLegacyAppUrl } = await import("./lib/app-url.ts");
    return {
      default: function LegacyNewRouteInner() {
        const location = useLocation();
        const appPage = resolveLegacyAppUrl("/new", untrack(() => location.search));
        return appPage ? <Navigate href={appPage} /> : <InstallView />;
      },
    };
  }),
);

/**
 * The store and install page. An old `/new?capsule=<id>` link — that locator
 * alone — opens the app's own page instead. Only the URL this route was
 * entered with counts: the install page's own in-page navigation keeps it.
 * Entering with query params from another route (e.g. `/apps/:id` ->
 * `/new?git=...` or `/install` -> `/new?...`) mounts the `"install"`-scoped
 * wrapper so the install dictionary loads before `AppInstallPage` renders,
 * while bare `/new` keeps `<InstallView />` mounted across Store -> listing
 * clicks so the catalog state stays intact.
 */
function NewRoute() {
  const location = useLocation();
  const initialSearch = untrack(() => location.search);
  const hasLegacyCapsule = new URLSearchParams(initialSearch).has("capsule");
  if (hasLegacyCapsule) return <LegacyNewRoute />;
  return initialSearch ? <InstallDetailView /> : <InstallView />;
}
function preloadNewRoute({ location }: RoutePreloadFuncArgs) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  if (new URLSearchParams(location.search).has("capsule")) {
    void LegacyNewRoute.preload().catch(() => {});
    return;
  }
  const target = location.search ? InstallDetailView : InstallView;
  void target.preload().catch(() => {});
}

/**
 * Legacy workspace settings routes remain graceful entrances during migration.
 * Connections have their own route; usage lives under Account. Removed workspace
 * management routes return to the Account profile.
 */
function legacyWorkspaceSettingsTarget(tab: string | undefined): string {
  switch (tab) {
    case "members":
      return "/account";
    case "connections":
      return "/connections";
    case "billing":
      return "/account/usage";
    case "interface-recovery":
      return "/";
    default:
      return "/account";
  }
}

function RedirectLegacyWorkspaceSettingsTab() {
  const params = useParams<{ tab: string }>();
  return <RedirectWithQuery to={legacyWorkspaceSettingsTarget(params.tab)} />;
}

function ReadyShellLayout(props: RouteSectionProps) {
  const location = useLocation();
  onCleanup(
    setPageMessageLocation(() => ({
      pathname: untrack(() => location.pathname),
      search: untrack(() => location.search),
    })),
  );
  return <RuntimeDiscovery retainInitialStatus><ShellLayout {...props} /></RuntimeDiscovery>;
}

function ReadySignInCallbackView() {
  return <RuntimeDiscovery retainInitialStatus><SignInCallbackView /></RuntimeDiscovery>;
}

function App() {
  return (
    <Router>
      {/* Public — no session required. */}
      <Route path="/sign-in" component={SignInView} />
      <Route path="/sign-in/callback" component={ReadySignInCallbackView} />
      <Route path="/install" component={InstallEntryRoute} />
      <Route path="/oauth" component={ServerOwnedRouteReload} />
      <Route path="/oauth/*path" component={ServerOwnedRouteReload} />
      <Route path="/legal/:page" component={() => <LegalView />} />
      <Route path="/support" component={() => <LegalView page="support" />} />
      {/* Legacy external aliases. Current website CTAs avoid open signup, but
          old links should still land on the only sign-in screen. */}
      <Route
        path="/signup"
        component={() => <RedirectWithQuery to="/sign-in" />}
      />
      <Route
        path="/login"
        component={() => <RedirectWithQuery to="/sign-in" />}
      />

      {/* Signed-in surface — ShellLayout owns AuthGuard + chrome. Primary
          destinations: / (ホーム), /new (ストア: browse AND install in one
          page), /connections (接続), /account (アカウント: profile and usage). An app's page
          (`/apps/:id`, canonical) and the run details opened from its history
          stay routable. */}
      <Route component={ReadyShellLayout}>
        <Route path="/" component={AppListView} />
        <Route path="/new" component={NewRoute} preload={preloadNewRoute} />
        <Route path="/connections" component={ConnectionsView} />
        <Route path="/account/connections" component={() => <RedirectWithQuery to="/connections" />} />
        <Route path="/account" component={AccountView} />
        <Route path="/account/billing" component={() => <RedirectWithQuery to="/account/usage" />} />
        <Route path="/account/:section" component={AccountView} />
        <Route path="/apps/:id" component={AppPage} preload={preloadAppPage} />
        <Route path="/runs/:id" component={RunView} />
        {/* Notifications link grouped updates here. */}
        <Route path="/run-groups/:id" component={RunGroupView} />
        <Route path="/notifications" component={NotificationsView} />
      </Route>

      {/* The store browser and the add flow are ONE page (`/new`). `/store` was
          the second, duplicate store surface and is now just a compatibility
          entrance for older links — query intact, so a store deep link still
          pre-fills. */}
      <Route path="/store" component={() => <RedirectWithQuery to="/new" />} />

      {/* Old paths → where that behavior lives now. Screens that were internal
          concepts (run list, activity, the all-apps list)
          became parts of each app's page, which ホーム lists. Settings,
          management and Workspace tabs now lead to Account or Home. /install is
          the external install link (client-handled): it forwards its query to
          /new, where lib/install-link.ts pre-fills the Git form — pre-fill
          only, the visitor always confirms before anything installs. A
          provider OAuth helper callback opens /connections with its result query.
          The all-apps list is ホーム, so /apps lands there; an app's
          own page is /apps/:id. */}
      <Route path="/home" component={() => <Navigate href="/" />} />
      <Route path="/apps" component={() => <Navigate href="/" />} />
      <Route path="/workloads" component={() => <Navigate href="/" />} />
      <Route path="/runs" component={() => <Navigate href="/" />} />
      <Route path="/activity" component={() => <Navigate href="/" />} />
      <Route path="/graph" component={() => <Navigate href="/" />} />
      <Route path="/sources" component={() => <Navigate href="/" />} />
      <Route path="/services" component={() => <Navigate href="/" />} />
      <Route path="/capsules" component={() => <Navigate href="/" />} />
      <Route path="/apps/:id/:tab" component={RedirectLegacyAppPage} />
      <Route path="/workloads/:id" component={RedirectLegacyAppPage} />
      <Route path="/workloads/:id/:tab" component={RedirectLegacyAppPage} />
      <Route path="/services/:id" component={RedirectLegacyAppPage} />
      <Route path="/services/:id/:tab" component={RedirectLegacyAppPage} />
      <Route path="/capsules/:id" component={RedirectLegacyAppPage} />
      <Route path="/capsules/:id/:tab" component={RedirectLegacyAppPage} />
      <Route path="/settings" component={() => <Navigate href="/account" />} />
      <Route
        path="/settings/account"
        component={() => <Navigate href="/account" />}
      />
      <Route
        path="/settings/billing"
        component={() => <RedirectWithQuery to="/account/usage" />}
      />
      <Route
        path="/settings/manage"
        component={() => <Navigate href="/account" />}
      />
      <Route
        path="/settings/manage/hosted-resources"
        component={() => <Navigate href="/" />}
      />
      <Route
        path="/advanced/workspace"
        component={() => <Navigate href="/account" />}
      />
      <Route
        path="/advanced/workspace/:tab"
        component={RedirectLegacyWorkspaceSettingsTab}
      />
      <Route
        path="/workspace/settings"
        component={() => <Navigate href="/account" />}
      />
      <Route
        path="/workspace/settings/:tab"
        component={RedirectLegacyWorkspaceSettingsTab}
      />
      <Route
        path="/members"
        component={() => <Navigate href="/account" />}
      />
      <Route
        path="/backups"
        component={() => <Navigate href="/account" />}
      />
      <Route
        path="/output-shares"
        component={() => <Navigate href="/account" />}
      />
      <Route
        path="/providers"
        component={() => <Navigate href="/connections" />}
      />
      <Route
        path="/billing"
        component={() => <RedirectWithQuery to="/account/usage" />}
      />
      <Route
        path="/account/settings"
        component={() => <Navigate href="/account" />}
      />
      <Route
        path="/account/profile"
        component={() => <Navigate href="/account" />}
      />
      <Route
        path="/account/sessions"
        component={() => <Navigate href="/account" />}
      />
      {/* Anything else is a real 404 — no silent bounce to home. */}
      <Route path="*" component={NotFoundView} />
    </Router>
  );
}

function mountDashboard(root: HTMLElement): void {
  render(
    () => (
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    ),
    root,
  );
}

// Fetch just the requested screen alongside discovery. The router still
// waits for capabilities and a verified session before mounting private UI.
const entryPath = window.location.pathname;
// Only direct entries under ShellLayout can reuse the early session read.
// Public auth pages and compatibility redirects keep their own startup flow.
const signedInEntry = SHELL_ENTRY_PATH.test(entryPath);
const root = document.getElementById("root");
if (!root) throw new Error("dashboard mount target #root not found");
const boot = document.getElementById("dashboard-boot-loading");
// Leave single-use callbacks and server redirects in their owning flows.
if (boot) retainBootStatus(boot, root, signedInEntry || /^\/(?:sign-in|legal\/[^/]+|support)\/?$/u.test(entryPath));
const runtimeReady = initializeTakosumiRuntimeCapabilities();
if (signedInEntry) {
  // Select the session route from discovery, then check it alongside the
  // dictionary and screen chunks. AuthGuard shares this read on mount.
  const preload = createEntryPreloader();
  const sessionStarted = Promise.all([runtimeReady, preload(() => import("./views/account/lib/session.ts"))])
    .then(([capabilities, session]) => {
      if (capabilities && window.location.pathname === entryPath) session.preloadInitialSession();
    })
    .catch(() => {});

  // The shared shell can load while discovery is still pending.
  const shellReady = preload(() => ShellLayout.preload()).catch(() => {});
  const entryScreen = {
    "": AppListView,
    new: !window.location.search
      ? InstallView
      : new URLSearchParams(window.location.search).has("capsule")
        ? LegacyNewRoute
        : InstallDetailView,
    connections: ConnectionsView,
    notifications: NotificationsView,
    account: AccountView,
    apps: appScreen(window.location),
    runs: RunView,
    "run-groups": RunGroupView,
  };
  const section = entryPath.split("/")[1]?.toLowerCase() as keyof typeof entryScreen;
  const preloadColdAccountSection = (pathname: string) => {
    const normalized = pathname.replace(/\/+$/u, "").toLowerCase();
    if (normalized === "/account") {
      void preload(() => import("./views/account/sections/ProfileSection.tsx")).catch(() => {});
    } else if (normalized === "/account/usage" || normalized === "/account/billing") {
      void preload(() => import("./views/workspace/tabs/BillingTab.tsx")).catch(() => {});
      void preload(() => import("./views/workspace/tabs/BillingCloudUsageSection.tsx")).catch(() => {});
      void runtimeReady
        .then((capabilities) => {
          if (
            capabilities &&
            window.location.pathname === entryPath &&
            hasPlatformExtensionCapability("billing.commercial.v1")
          ) {
            void preload(() =>
              Promise.all([
                import("./components/billing/CommercialBillingPanel.tsx"),
                ensurePageMessages("commercial-billing"),
              ]),
            ).catch(() => {});
          }
        })
        .catch(() => {});
    } else if (normalized === "/account/cli") {
      void preload(() => import("./views/account/components/TakosumiApiKeysCard.tsx")).catch(() => {});
    } else if (normalized === "/account/devices") {
      void preload(() => import("./views/account/components/NotificationDevicesCard.tsx")).catch(() => {});
    }
  };
  // Give the session request a chance to leave before the larger screen
  // imports fill the browser's queue. Never wait for its response. A slow
  // discovery must not block screen downloads once the shell code is ready.
  void Promise.race([sessionStarted, shellReady]).then(() => {
    if (window.location.pathname !== entryPath) return;
    const screen = entryScreen[section];
    if (screen) void preload(() => screen.preload()).catch(() => {});
    if (screen === AccountView) preloadColdAccountSection(entryPath);
    if (screen === AppManagement && !isAppLaunchEntry(window.location)) {
      void preload(() => AppManagePage.preload()).catch(() => {});
      void ensurePageMessages("app-overview").catch(() => {});
    }
  });
}

if (entryPath === "/new" && !window.location.search) {
  // The catalog is public. Give it a head start on the signed-in shell, and let
  // the mounted Store reuse its response before it reads account-specific state.
  void Promise.all([
    runtimeReady,
    import("./lib/tcs-aggregate.ts"),
    import("./lib/tcs-servers.ts"),
  ]).then(([capabilities, catalog, stores]) => {
    if (capabilities) return catalog.prefetchDefaultTcsPage(stores.normalizeBase(stores.defaultStoreUrl()));
  }).catch(() => {});
}

// Mount public chrome once its language is ready. Routes wait for discovery
// only where they use composition-specific content or controls.
const showStartupFailure = () => {
  root.replaceChildren();
  render(() => <StartupFailure />, root);
};

void initializeI18n().then((i18nReady) => {
  if (i18nReady) mountDashboard(root);
  else showStartupFailure();
}).catch(showStartupFailure);
