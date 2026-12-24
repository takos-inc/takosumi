import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  connectProviderWithPopup,
  MAX_TRANSIENT_OAUTH_POLL_FAILURES,
} from "../../../dashboard/src/lib/connection-oauth-popup.ts";
import {
  ControlApiError,
  resetAppOwnershipCache,
} from "../../../dashboard/src/lib/control-api.ts";
import {
  canReconnectConnection,
  directLoginReconnectConfig,
  oauthReconnectHelper,
} from "../../../dashboard/src/views/workspace/connections/connection-row-actions.ts";
import type {
  ConnectionSetupCatalog,
  ProviderConnection,
} from "../../../dashboard/src/lib/control-api-connections.ts";

const DASHBOARD_SRC = resolve(import.meta.dir, "../../../dashboard/src");
const readSrc = (relPath: string) => readFileSync(resolve(DASHBOARD_SRC, relPath), "utf8");

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/^\s*\/\/.*$/gmu, "");
}

describe("Wave 16B — Billing / Usage CLS (C9Y-02) & Perf Rank 1", () => {
  const billingTab = readSrc("views/workspace/tabs/BillingTab.tsx");
  const cloudUsageSection = readSrc("views/workspace/tabs/BillingCloudUsageSection.tsx");
  const accountUsageCss = readSrc("views/workspace/tabs/account-usage.css");
  const cloudUsageCss = readSrc("views/workspace/tabs/billing-cloud-usage.css");
  const commercialPanel = readSrc("components/billing/CommercialBillingPanel.tsx");
  const commercialPanelCss = readSrc("components/billing/CommercialBillingPanel.css");
  const commercialDetails = readSrc("components/billing/CommercialBillingDetails.tsx");
  const commercialDetailsCss = readSrc("components/billing/CommercialBillingDetails.css");

  test("Rank 1a: moves .wb-billing-* CSS into CommercialBillingPanel.css while preserving Cycle 8 responsive & forced-colors craft", () => {
    expect(accountUsageCss).not.toContain(".wb-billing-");
    expect(accountUsageCss).not.toContain(".usage-clouds");
    expect(accountUsageCss).toContain(".platform-contribution-");

    expect(commercialPanel).toContain('import "./CommercialBillingPanel.css";');
    expect(commercialPanel).not.toContain("account-usage.css");

    expect(commercialPanelCss).toContain(".wb-billing-native");
    expect(commercialPanelCss).toContain("minmax(min(100%, 14rem), 1fr)");
    expect(commercialPanelCss).toMatch(
      /\.wb-billing-form-grid\s*\{[^}]*align-items:\s*end;/u,
    );
    expect(commercialPanelCss).toContain("@media (max-width: 48em)");
    expect(commercialDetails).toContain('import "./CommercialBillingDetails.css";');
    expect(commercialDetailsCss).toMatch(/@media \(forced-colors:\s*active\)/u);
  });

  test("Rank 1b: BillingTab lazy-loads BillingCloudUsageSection and keeps cold /account/usage free of connection/error-copy imports", () => {
    expect(billingTab).toContain(
      'routeModule(() => import("./BillingCloudUsageSection.tsx"))',
    );
    expect(billingTab).toContain("BillingCloudUsageSection.preload()");
    expect(billingTab).toContain("<ErrorBoundary");
    expect(billingTab).toContain("<Suspense");
    expect(billingTab).toContain("<BillingCloudUsageSection");
    expect(billingTab).not.toContain("ConnectionUsageBlock");
    expect(billingTab).not.toContain("control-api-connections.ts");
    expect(billingTab).not.toContain("visible-usage.ts");
    expect(billingTab).not.toContain("provider-labels.ts");
    expect(billingTab).not.toContain('from "../../../lib/error-copy.ts"');

    expect(cloudUsageSection).toContain('import "./billing-cloud-usage.css";');
    expect(cloudUsageSection).toContain('from "../../../lib/control-api-connections-read.ts"');
    expect(cloudUsageSection).not.toContain('from "../../../lib/error-copy.ts"');
    expect(cloudUsageSection).toContain('data-testid="provider-usage-section"');
    expect(cloudUsageSection).not.toMatch(
      /^import\s+ConnectionUsageBlock\s+from\s+"\.\.\/connections\/ConnectionUsageBlock\.tsx"/mu,
    );
    expect(cloudUsageSection).toMatch(
      /const ConnectionUsageBlock = lazy\(\s*routeModule\(\(\) => import\("\.\.\/connections\/ConnectionUsageBlock\.tsx"\)\),\s*\);/u,
    );
    expect(cloudUsageSection).toContain("const usageBlockReady = owned.length > 0 ? preloadUsageBlock() : undefined;");
    expect(cloudUsageSection).toContain("<ErrorBoundary");
    expect(cloudUsageSection).toContain("<Suspense");
  });

  test("C9Y-02: Toast preserves frame-0 layout height while deferring accessibility visibility, BillingTab coordinates data-route-pending, CommercialBillingPanel derives initial fields synchronously, and cloud usage removes late :has() hint toggle", () => {
    const toastSource = readSrc("components/ui/Toast.tsx");
    const componentsAppCss = readSrc("styles/components-app.css");
    expect(toastSource).not.toContain("<Show when={announce()}>");
    expect(toastSource).toContain('"tg-toast-pending": !announce()');
    expect(toastSource).toContain('setTimeout(() => setAnnounce(true), 0)');
    expect(toastSource).toContain('role={tone() === "error" ? "alert" : "status"}');
    expect(toastSource.match(/props\.children/gu)?.length).toBe(1);
    expect(componentsAppCss).toMatch(
      /\.tg-toast-pending > \*\s*\{\s*visibility:\s*hidden;\s*\}/u,
    );

    expect(billingTab).toContain(
      'data-route-pending={routePending() ? "" : undefined}',
    );
    expect(billingTab).toContain("const mayMountCommercialBilling = () =>");
    expect(billingTab).toContain("const commercialBillingPending = () =>");
    // Must only wait on contributions/CommercialBillingPanel when the commercial billing extension is enabled.
    expect(billingTab).toMatch(
      /const commercialBillingPending = \(\) =>\s*mayMountCommercialBilling\(\) &&/u,
    );
    expect(billingTab).toContain("const [settledCommercialKeys, setSettledCommercialKeys]");
    expect(billingTab).toContain("const activeCommercialKeys = createMemo<readonly string[]>");
    expect(billingTab).toContain("activeCommercialKeys().some((key) => !settledCommercialKeys().has(key))");
    expect(billingTab).toContain("markCommercialSettled(`${contribution.id}:${workspaceId}`)");
    expect(billingTab).toContain("when={!aboveHistoryPending()}");

    expect(commercialPanel).toContain("readonly onSettled?: () => void;");
    expect(commercialPanel).toContain("if (hasEstablishedProfile() && serverType) return serverType;");
    expect(commercialPanel).toContain("if (hasEstablishedProfile() && serverCountry) return serverCountry;");
    expect(commercialDetails).toContain("const autoRecharge = (): CommercialBillingAutoRechargeSettings | undefined =>");
    expect(commercialPanel).not.toContain("setCustomerType(s.customerType)");

    // Late :has() toggle caused a +28px jump above ul.acct-list; hint is now reactive.
    expect(cloudUsageCss).not.toContain(":not(:has(.conn-usage-bar))");
    expect(accountUsageCss).not.toContain(":not(:has(.conn-usage-bar))");
    expect(cloudUsageSection).toContain("INITIAL_COALESCE_CAP_MS");
    expect(cloudUsageSection).toContain("MAX_INITIAL_VISIBLE_COALESCE");
    expect(cloudUsageSection).toContain("<Show when={hasUsageBars()}>");
    expect(cloudUsageSection).toMatch(
      /await Promise\.race\(\[allReads, capPromise\]\);[\s\S]*?props\.signal\.removeEventListener\("abort", onAbort\);/u,
    );
    expect(cloudUsageSection).toMatch(
      /onCleanup\(\(\) => \{[\s\S]*?clearTimeout\(activeCapTimer\);[\s\S]*?props\.signal\.removeEventListener\("abort", activeCapAbort\);/u,
    );
  });
});

describe("Wave 16B — Account CSS Split (Perf Rank 7b)", () => {
  const settingsSurfaceCss = readSrc("styles/settings-surface.css");
  const accountViewsCss = readSrc("styles/account-views.css");
  const accountSubpagesCss = readSrc("styles/account-subpages.css");
  const signInMethodsCss = readSrc("views/account/components/SignInMethodsCard.css");
  const profileSection = readSrc("views/account/sections/ProfileSection.tsx");
  const apiKeysCard = readSrc("views/account/components/TakosumiApiKeysCard.tsx");
  const devicesCard = readSrc("views/account/components/NotificationDevicesCard.tsx");
  const signInMethodsCard = readSrc("views/account/components/SignInMethodsCard.tsx");
  const billingTab = readSrc("views/workspace/tabs/BillingTab.tsx");
  const cloudUsageSection = readSrc("views/workspace/tabs/BillingCloudUsageSection.tsx");

  test("moves subpage-only rules out of account-views.css into account-subpages.css, isolates SignInMethodsCard.css off cold /account, and keeps ProfileSection free of static DeferredSettings", () => {
    for (const selector of [
      ".acct-list",
      ".acct-row",
      ".acct-confirm",
      ".tg-settings-tip",
    ]) {
      expect(accountViewsCss).not.toContain(selector);
      expect(accountSubpagesCss).toContain(selector);
    }
    for (const selector of [".tg-settings-back", ".tg-settings-section-head"]) {
      expect(accountViewsCss).not.toContain(selector);
      expect(settingsSurfaceCss).toContain(selector);
    }

    // SignInMethodsCard owns .acct-sign-in-methods* so cold /account never downloads account-subpages.css.
    expect(accountViewsCss).not.toContain(".acct-sign-in-methods");
    expect(accountSubpagesCss).not.toContain(".acct-sign-in-methods");
    expect(signInMethodsCss).toContain(".acct-sign-in-methods {");
    expect(signInMethodsCss).toContain(".acct-sign-in-methods-actions {");
    expect(signInMethodsCard).toContain('import "./SignInMethodsCard.css";');
    expect(signInMethodsCard).not.toContain("account-subpages.css");

    for (const caller of [apiKeysCard, devicesCard]) {
      expect(caller).toContain("account-subpages.css");
    }
    expect(billingTab).not.toContain("account-subpages.css");
    expect(cloudUsageSection).not.toContain("account-subpages.css");

    expect(profileSection).not.toContain("DeferredSettings");
    expect(profileSection).toContain("<Show when={!sharedAccount}>");
  });
});

describe("Wave 16B — Connections Flows, Forced-Colors, CLS & Lazy Row Details", () => {
  const createForm = readSrc("views/workspace/connections/ConnectionCreateForm.tsx");
  const connectionsTab = readSrc("views/workspace/tabs/ConnectionsTab.tsx");
  const rowDetails = readSrc("views/workspace/connections/ConnectionRowDetails.tsx");
  const rowActions = readSrc("views/workspace/connections/connection-row-actions.ts");
  const connectionsViewsCss = readSrc("styles/connections-views.css");
  const rowDetailsCss = readSrc("views/workspace/connections/connection-row-details.css");
  const usageBlockCss = readSrc("views/workspace/connections/ConnectionUsageBlock.css");

  test("C9X-15: ConnectionCreateForm fences all 4 submit paths with currentSessionCheck, guards IME Enter on both forms, and sets autocomplete=new-password on secrets", () => {
    expect(createForm).toContain(
      'import { currentSessionCheck } from "../../account/lib/session.ts";',
    );
    const sessionCaptures = createForm.match(
      /const sessionIsCurrent = currentSessionCheck\(\);/gu,
    );
    expect(sessionCaptures?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(createForm).toContain("if (!sessionIsCurrent()) return;");

    const imeFormGuards = createForm.match(
      /event\.key === "Enter" && isImeComposing\(event\)/gu,
    );
    expect(imeFormGuards?.length ?? 0).toBeGreaterThanOrEqual(2);

    expect(createForm).toContain('autocomplete={field().secret ? "new-password" : "off"}');
    expect(createForm).toContain('autocomplete="new-password"');
  });

  test("C9Y-03, C9Y-05, C9Y-07, C9Y-08: forced-colors progress bars, mobile badge padding, search focus ring, and CLS-free collapsed rows", () => {
    // C9Y-03: forced-colors progress bars inside ConnectionUsageBlock.css beat .usage-at-limit .conn-usage-bar-fill (0,2,0).
    expect(usageBlockCss).toMatch(
      /@media \(forced-colors:\s*active\)\s*\{[^}]*\.conn-usage-bar\s*\{\s*outline:\s*1px solid CanvasText;\s*\}[^}]*\.conn-usage-bar \.conn-usage-bar-fill\s*\{\s*background:\s*CanvasText;\s*forced-color-adjust:\s*none;\s*\}/u,
    );

    // C9Y-07: transparent base outline + forced-colors Highlight ring on .conn-search:focus-within.
    expect(connectionsViewsCss).toMatch(
      /\.conn-search:focus-within\s*\{[^}]*outline:\s*2px solid transparent;\s*outline-offset:\s*2px;/u,
    );

    // C9Y-05 & C9Y-07 forced-colors overrides appear AFTER @media (max-width: 640px).
    const mobileIdx = connectionsViewsCss.indexOf("@media (max-width: 640px)");
    const forcedColorsIdx = connectionsViewsCss.indexOf("@media (forced-colors: active)");
    expect(mobileIdx).toBeGreaterThan(0);
    expect(forcedColorsIdx).toBeGreaterThan(mobileIdx);
    const forcedColorsBlock = connectionsViewsCss.slice(forcedColorsIdx);
    expect(forcedColorsBlock).toMatch(
      /\.conn-search:focus-within\s*\{\s*outline:\s*2px solid Highlight;\s*outline-offset:\s*2px;/u,
    );
    expect(forcedColorsBlock).toMatch(
      /\.conn-summary-badges \.tg-badge:not\(\.tg-badge-muted\)\s*\{\s*padding-inline:\s*8px;/u,
    );

    // C9Y-08: data-route-pending during initial load + stable row heights so late pills never shift siblings.
    expect(connectionsTab).toContain(
      'data-route-pending={initialListPending() ? "" : undefined}',
    );
    expect(connectionsViewsCss).toMatch(
      /\.conn-details > summary\.tg-settings-row\s*\{[^}]*min-height:\s*4\.25rem;/u,
    );
    expect(connectionsViewsCss).toMatch(
      /@media \(min-width:\s*721px\)\s*\{[^}]*\.conn-details > summary \.conn-summary-badges\s*\{\s*flex-wrap:\s*nowrap;/u,
    );
    const desktopBlock = connectionsViewsCss.slice(
      connectionsViewsCss.indexOf("@media (min-width: 721px)"),
      connectionsViewsCss.indexOf("@media (max-width: 720px)"),
    );
    expect(desktopBlock).toMatch(
      /\.conn-details > summary \.tg-settings-row-text\s*\{[^}]*overflow:\s*hidden;/u,
    );
    expect(desktopBlock).toMatch(
      /\.conn-details > summary \.tg-settings-label,\s*\.conn-details > summary \.tg-settings-note\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/u,
    );
    expect(connectionsViewsCss.match(/min-height:\s*2\.875rem;/gu)?.length).toBe(3);
    expect(connectionsViewsCss).not.toContain("min-height: 1.5rem;");
    expect(connectionsViewsCss).not.toContain("align-content: center;");
  });

  test("Rank 4 & C9X-16: lazy ConnectionRowDetails/actions drop action.tsx & takoform-direct-login.ts from cold ConnectionsTab, restore reconnect focus, reset search on workspace change, and add empty-search Clear button", () => {
    expect(connectionsTab).toMatch(
      /routeModule\(\s*\(\) => import\("\.\.\/connections\/ConnectionRowDetails\.tsx"\),?\s*\)/u,
    );
    expect(connectionsTab).toMatch(
      /routeModule\(\s*\(\) => import\("\.\.\/connections\/connection-row-actions\.ts"\),?\s*\)/u,
    );
    expect(connectionsTab).not.toContain("action.tsx");
    expect(connectionsTab).not.toContain("takoform-direct-login.ts");
    expect(connectionsTab).not.toContain("confirm-dialog.ts");
    expect(connectionsTab).not.toContain('from "../../../lib/error-copy.ts"');
    expect(rowDetails).not.toContain('from "../../../lib/error-copy.ts"');
    expect(rowActions).not.toContain('from "../../../lib/error-copy.ts"');

    // Expanded-row CSS lives in connection-row-details.css, not cold connections-views.css.
    expect(rowDetails).toContain('import "./connection-row-details.css";');
    expect(connectionsViewsCss).not.toMatch(/\.conn-detail-body\s*\{/u);
    expect(connectionsViewsCss).not.toMatch(/\.conn-apps-list\s*\{/u);
    expect(rowDetailsCss).toContain(".conn-detail-body");
    expect(rowDetailsCss).toContain(".conn-apps-list");

    // C9X-16: workspace-change search reset (consuming matching listReturn skip once),
    // empty-search secondary Clear button, and reconnect focus restoration.
    expect(connectionsTab).toMatch(
      /let listReturnWorkspaceApplied = false;\s*createEffect\(\s*on\(\s*connectionListWorkspaceId,\s*\(nextWorkspaceId\)\s*=>\s*\{[\s\S]*?!listReturnWorkspaceApplied &&\s*listReturn &&\s*listReturn\.workspaceId === nextWorkspaceId[\s\S]*?listReturnWorkspaceApplied = true;\s*return;[\s\S]*?listReturnWorkspaceApplied = true;\s*setConnectionSearch\(""\);/u,
    );
    expect(connectionsTab).toContain('class="conn-search-empty" role="status"');
    expect(connectionsTab).toContain("onClick={clearConnectionSearch}");
    expect(connectionsTab).toContain("restoreFocusAfterReconnect");
    expect(connectionsTab).toContain('[data-testid="conn-test-btn"]:not([disabled])');
    expect(rowDetails).toContain('data-testid="conn-test-btn"');
    expect(rowActions).toContain("options.restoreFocusAfterReconnect(connection.id)");

    // Returned row summary re-aligns after lazy ConnectionRowDetails mounts while bindings
    // are in flight, and cancels alignFrame on user input, app-link focus, and cleanup.
    const listReturnBlock = connectionsTab.slice(
      connectionsTab.indexOf("if (listReturn) {"),
      connectionsTab.indexOf("const providerConnectionRows ="),
    );
    expect(listReturnBlock).toContain("let alignFrame = 0;");
    expect(listReturnBlock).toContain("const alignReturnedSummary = () => {");
    expect(listReturnBlock).toContain("else alignReturnedSummary();");
    expect(listReturnBlock).toMatch(
      /onListInteraction\(\(\) => \{\s*cancelled = true;\s*cancelAnimationFrame\(alignFrame\);\s*\}\);/u,
    );
    expect(listReturnBlock).toMatch(
      /onCleanup\(\(\) => \{[\s\S]*?cancelAnimationFrame\(frame\);\s*cancelAnimationFrame\(alignFrame\);/u,
    );
    expect(listReturnBlock).toMatch(
      /focusedApp = true;\s*cancelAnimationFrame\(alignFrame\);\s*restoreListFocus\(appLink, listReturn\.linkTop\);/u,
    );
    expect(listReturnBlock).toMatch(
      /if \(usageDone && row\.querySelector\("\.conn-detail-body"\)\) \{[\s\S]*?restoreListFocus\(summary, listReturn\.rowTop\);[\s\S]*?stop\(\);/u,
    );

    // Pure reconnect helpers work identically after extraction.
    const catalog: ConnectionSetupCatalog = {
      recipes: [],
      oauthHelpers: [
        {
          id: "helper_1",
          providerSource: "registry.opentofu.org/example/cloud",
          credentialRecipe: { id: "cloud", authMode: "oauth" },
        },
      ],
      takoformV1DirectLogin: {
        enabled: true,
        recipeId: "edge",
        presets: [
          {
            id: "preset_1",
            label: "Edge",
            endpoint: "https://edge.example.test",
          },
        ],
      },
    };
    const expiredOAuth: ProviderConnection = {
      id: "conn_1",
      provider: "cloud",
      providerSource: "registry.opentofu.org/example/cloud",
      scope: "personal",
      status: "expired",
      materialization: "oauth",
      credentialRecipe: { id: "cloud", authMode: "oauth", secretPartition: "p" },
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
    };
    const verifiedOAuth: ProviderConnection = { ...expiredOAuth, status: "verified" };
    const operatorOAuth: ProviderConnection = { ...expiredOAuth, scope: "operator" };
    const directLoginConn: ProviderConnection = {
      ...expiredOAuth,
      id: "conn_2",
      provider: "edge",
      providerSource: "registry.opentofu.org/example/edge",
      materialization: "env",
      credentialRecipe: { id: "edge", authMode: "direct_login", secretPartition: "p" },
      scopeHints: { providerSettings: { presetId: "preset_1" } },
    };

    expect(oauthReconnectHelper(expiredOAuth, catalog)?.id).toBe("helper_1");
    expect(oauthReconnectHelper(operatorOAuth, catalog)).toBeUndefined();
    expect(canReconnectConnection(expiredOAuth, catalog, false)).toBe(true);
    expect(canReconnectConnection(verifiedOAuth, catalog, false)).toBe(false);
    expect(canReconnectConnection(verifiedOAuth, catalog, true)).toBe(true);
    expect(canReconnectConnection(operatorOAuth, catalog, false)).toBe(false);
    expect(directLoginReconnectConfig(directLoginConn, catalog)).toBeDefined();
    expect(canReconnectConnection(directLoginConn, catalog, false)).toBe(true);
  });

  test("C9X-16: connectProviderWithPopup bounds consecutive transient poll failures with exponential backoff and pauses while offline", async () => {
    expect(MAX_TRANSIENT_OAUTH_POLL_FAILURES).toBe(5);

    const realFetch = globalThis.fetch;
    const realTimeout = globalThis.setTimeout;
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");

    class SilentChannel {
      set onmessage(_listener: (event: { data: unknown }) => void) {}
      close() {}
    }

    const listeners = new Map<string, Set<() => void>>();
    const mockWindow = {
      location: { origin: "https://dashboard.example.test" },
      addEventListener: (type: string, fn: () => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      },
    };
    let online = true;
    const mockNavigator = {
      get onLine() {
        return online;
      },
    };

    Object.defineProperty(globalThis, "window", { configurable: true, value: mockWindow });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: mockNavigator });
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      value: SilentChannel,
    });

    const recordedDelays: number[] = [];
    globalThis.setTimeout = ((
      callback: TimerHandler,
      milliseconds?: number,
      ...args: unknown[]
    ) => {
      if (typeof milliseconds === "number" && milliseconds > 0) {
        recordedDelays.push(milliseconds);
      }
      // Fast-forward short poll intervals (<=15s) while leaving long deadline/timeout timers intact.
      const delay = typeof milliseconds === "number" && milliseconds > 15_000 ? milliseconds : 0;
      return realTimeout(callback, delay, ...args);
    }) as typeof setTimeout;

    try {
      // 1. 5 consecutive transient 503 poll errors reject with bounded exponential backoff.
      resetAppOwnershipCache();
      recordedDelays.length = 0;
      let reads = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/api/v1/apps?projection=home") {
          return Response.json({ projection: "home", apps: [] });
        }
        if (path === "/api/v1/connections") {
          reads += 1;
          if (reads === 1) return Response.json({ connections: [] });
          return Response.json(
            { error: { code: "service_unavailable", message: "Service Unavailable" } },
            { status: 503 },
          );
        }
        if (path.endsWith("/oauth/helper/start")) {
          return Response.json({
            authorizationUrl: "https://provider.example.test/auth",
            state: "flow_bounded_fail",
          });
        }
        throw new Error(`unexpected ${path}`);
      }) as typeof fetch;

      const caught = await connectProviderWithPopup({
        helper: {
          id: "helper",
          providerSource: "p",
          credentialRecipe: { id: "recipe", authMode: "oauth" },
        },
        signal: new AbortController().signal,
        popup: null,
      }).catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(ControlApiError);
      expect((caught as ControlApiError).status).toBe(503);
      // 1 initial snapshot + MAX_TRANSIENT_OAUTH_POLL_FAILURES poll failures = 6 reads total.
      expect(reads).toBe(1 + MAX_TRANSIENT_OAUTH_POLL_FAILURES);
      // Exclude control-api's 30s fetch timeout timers; assert only OAuth poll backoff delays.
      const pollDelays = recordedDelays.filter((ms) => ms < 30_000);
      expect(pollDelays).toContain(1500);
      expect(pollDelays).toContain(3000);
      expect(pollDelays).toContain(6000);
      expect(pollDelays).toContain(12000);
      expect(Math.max(...pollDelays)).toBeLessThanOrEqual(12000);

      // 2. Offline pause stops issuing poll fetches until the window "online" event fires.
      resetAppOwnershipCache();
      recordedDelays.length = 0;
      let offlineReads = 0;
      const created = {
        id: "conn_offline_resume_1",
        scope: "personal",
        status: "verified",
        credentialRecipe: { id: "recipe", authMode: "oauth" },
        createdAt: new Date().toISOString(),
      };
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/api/v1/apps?projection=home") {
          return Response.json({ projection: "home", apps: [] });
        }
        if (path === "/api/v1/connections") {
          offlineReads += 1;
          if (offlineReads === 1) {
            return Response.json({ connections: [] });
          }
          return Response.json({ connections: [created] });
        }
        if (path.endsWith("/oauth/helper/start")) {
          // Drop offline right before polling begins.
          online = false;
          return Response.json({
            authorizationUrl: "https://provider.example.test/auth",
            state: "flow_offline_resume",
          });
        }
        throw new Error(`unexpected ${path}`);
      }) as typeof fetch;

      const pending = connectProviderWithPopup({
        helper: {
          id: "helper",
          providerSource: "p",
          credentialRecipe: { id: "recipe", authMode: "oauth" },
        },
        signal: new AbortController().signal,
        popup: null,
      });

      // Give microtasks/timers a chance to run while offline: must NOT poll.
      await new Promise((r) => realTimeout(r, 25));
      expect(offlineReads).toBe(1);
      expect(listeners.get("online")?.size ?? 0).toBe(1);

      // Coming back online immediately unblocks polling and resolves.
      online = true;
      for (const fn of [...(listeners.get("online") ?? [])]) fn();
      const resumed = await pending;
      expect(resumed.id).toBe(created.id);
      expect(offlineReads).toBe(2);
      expect(listeners.get("online")?.size ?? 0).toBe(0);
    } finally {
      resetAppOwnershipCache();
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realTimeout;
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
      if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
      else Reflect.deleteProperty(globalThis, "BroadcastChannel");
    }
  });

  test("CSS tokens and em-dash hygiene hold across all Wave 16B touched files", () => {
    const tokensCss = readSrc("styles/tokens.css");
    const definedTokens = new Set(
      Array.from(tokensCss.matchAll(/(--tg-[a-z0-9-]+)\s*:/gu), (m) => m[1]!),
    );
    for (const cssPath of [
      "components/billing/CommercialBillingPanel.css",
      "components/billing/CommercialBillingDetails.css",
      "views/workspace/tabs/account-usage.css",
      "views/workspace/tabs/billing-cloud-usage.css",
      "styles/settings-surface.css",
      "styles/account-views.css",
      "styles/account-subpages.css",
      "styles/api-keys.css",
      "views/account/components/SignInMethodsCard.css",
      "styles/connections-views.css",
      "views/workspace/connections/connection-row-details.css",
      "views/workspace/connections/ConnectionUsageBlock.css",
    ]) {
      const css = readSrc(cssPath);
      for (const match of css.matchAll(/var\((--tg-[a-z0-9-]+)\)/gu)) {
        expect(definedTokens.has(match[1]!)).toBe(true);
      }
    }

    for (const tsxPath of [
      "views/workspace/tabs/BillingTab.tsx",
      "views/workspace/tabs/BillingCloudUsageSection.tsx",
      "components/billing/CommercialBillingPanel.tsx",
      "components/billing/CommercialBillingDetails.tsx",
      "views/account/sections/ProfileSection.tsx",
      "views/account/components/SignInMethodsCard.tsx",
      "views/account/components/SignInPasswordForm.tsx",
      "views/workspace/tabs/ConnectionsTab.tsx",
      "views/workspace/connections/ConnectionRowDetails.tsx",
      "views/workspace/connections/connection-row-actions.ts",
      "views/workspace/connections/ConnectionCreateForm.tsx",
    ]) {
      expect(stripComments(readSrc(tsxPath))).not.toContain("\u2014");
    }
  });
});
