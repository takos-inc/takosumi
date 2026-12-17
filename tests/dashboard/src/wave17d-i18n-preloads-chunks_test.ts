/**
 * Wave 17D regression tests:
 * - Rank 1: Deep i18n domain slice splitting (`app` -> `app-overview` + `app-manage`,
 *   dissolved `flow` -> `app-phone` + `run-review` + `runs` + `app-overview` + `app-manage` + tiny `home`,
 *   `billing` -> `usage` + `commercial-billing`, `errors` -> `run-errors` + `error-copy`),
 *   hard invariants (`SCOPE_SLICES.home` = 1 slice, `SCOPE_SLICES.account` = 2 slices),
 *   zero `"flow"` slice refs in `dashboard/src/`, and lazy `ensurePageMessages(...)` route coverage.
 * - Rank 2 CSS finish: `BillingCloudUsageSection.tsx` drops `account-subpages.css` in favor of
 *   self-contained scoped `.usage-clouds` rules in `billing-cloud-usage.css`.
 * - Ranks 2 / 6 / 9: Parallel entry preloads in `dashboard/src/index.tsx` for cold
 *   `/account/:section`, bare `/new` (`StorePage`), and `/apps/:id` (`AppManagePage` + `app-overview`).
 * - Rank 8 part 2: `control-api-core.ts` domain slimming (`control-api-usage.ts`,
 *   `control-api-notifications.ts`, `control-api-write.ts`, `control-api-apps-read.ts`) with
 *   100% barrel parity and `install-return-context.ts` independence from `app-url.ts`.
 * - Rank 10: `dashboard/vite.config.ts` micro-chunk consolidation, `modulePreload: { polyfill: false }`,
 *   `moduleSideEffects`, and public `/sign-in` + `/legal/*` isolation.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { ALL_MESSAGE_SLICES, resolveInitialScope, SCOPE_SLICES } from "../../../dashboard/src/i18n/loader.ts";
import { en } from "../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../dashboard/src/i18n/ja.ts";
import { jaPublic } from "../../../dashboard/src/i18n/public/ja.ts";
import { jaHome } from "../../../dashboard/src/i18n/home/ja.ts";
import { jaAccount } from "../../../dashboard/src/i18n/account/ja.ts";
import { jaUsage } from "../../../dashboard/src/i18n/usage/ja.ts";
import { enUsage } from "../../../dashboard/src/i18n/usage/en.ts";
import { jaCommercialBilling } from "../../../dashboard/src/i18n/commercial-billing/ja.ts";
import { enCommercialBilling } from "../../../dashboard/src/i18n/commercial-billing/en.ts";
import { jaNotifications } from "../../../dashboard/src/i18n/notifications/ja.ts";
import { jaConnections } from "../../../dashboard/src/i18n/connections/ja.ts";
import { jaRunErrors } from "../../../dashboard/src/i18n/run-errors/ja.ts";
import { enRunErrors } from "../../../dashboard/src/i18n/run-errors/en.ts";
import { jaErrorCopy } from "../../../dashboard/src/i18n/error-copy/ja.ts";
import { enErrorCopy } from "../../../dashboard/src/i18n/error-copy/en.ts";
import { jaRuns } from "../../../dashboard/src/i18n/runs/ja.ts";
import { jaRunReview } from "../../../dashboard/src/i18n/run-review/ja.ts";
import { enRunReview } from "../../../dashboard/src/i18n/run-review/en.ts";
import { jaAppOverview } from "../../../dashboard/src/i18n/app-overview/ja.ts";
import { enAppOverview } from "../../../dashboard/src/i18n/app-overview/en.ts";
import { jaAppManage } from "../../../dashboard/src/i18n/app-manage/ja.ts";
import { enAppManage } from "../../../dashboard/src/i18n/app-manage/en.ts";
import { jaAppPhone } from "../../../dashboard/src/i18n/app-phone/ja.ts";
import { enAppPhone } from "../../../dashboard/src/i18n/app-phone/en.ts";
import { jaInstall } from "../../../dashboard/src/i18n/install/ja.ts";
import * as controlApi from "../../../dashboard/src/lib/control-api.ts";
import * as controlApiUsage from "../../../dashboard/src/lib/control-api-usage.ts";
import * as controlApiNotifications from "../../../dashboard/src/lib/control-api-notifications.ts";
import * as controlApiWrite from "../../../dashboard/src/lib/control-api-write.ts";
import * as controlApiAppsRead from "../../../dashboard/src/lib/control-api-apps-read.ts";
import * as tcsClient from "../../../dashboard/src/lib/tcs-client.ts";
import * as tcsDetail from "../../../dashboard/src/lib/tcs-detail.ts";
import * as tcsListingIdentity from "../../../dashboard/src/lib/tcs-listing-identity.ts";
import { OfflineRouteError } from "../../../dashboard/src/lib/offline.ts";
import { ensureTcsDetail, peekStoreMeta } from "../../../dashboard/src/views/new/install-store-loaders.ts";

const root = resolve(import.meta.dir, "../../..");
const srcRoot = resolve(root, "dashboard/src");
const readSrc = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");
const readDashboard = (rel: string) => readFileSync(resolve(root, "dashboard", rel), "utf8");

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkFiles(full));
    } else if (/\.(ts|tsx)$/u.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe("Wave 17D — Deep i18n Slices, Parallel Preloads, CSS Finish, API Slimming & Chunk Consolidation", () => {
  test("Rank 1: preserves hard i18n invariants (home=1, account=2), dissolves flow/app/billing/errors monoliths, and guarantees 100% lossless assembly", () => {
    // Hard invariants: cold Home uses 1 slice, cold Account uses 2 slices.
    expect(SCOPE_SLICES.home).toEqual(["home"]);
    expect(SCOPE_SLICES.account).toEqual(["home", "account"]);

    // Monolithic directories and slice IDs are gone.
    for (const removed of ["app", "flow", "billing", "errors"]) {
      expect(existsSync(resolve(srcRoot, "i18n", removed))).toBe(false);
      expect(ALL_MESSAGE_SLICES as readonly string[]).not.toContain(removed);
    }
    expect(ALL_MESSAGE_SLICES).toEqual([
      "public",
      "home",
      "account",
      "usage",
      "commercial-billing",
      "notifications",
      "connections",
      "run-errors",
      "error-copy",
      "runs",
      "run-review",
      "app-overview",
      "app-manage",
      "app-phone",
      "install",
    ]);

    // Zero remaining `"flow"` slice references anywhere under dashboard/src/.
    for (const file of walkFiles(srcRoot)) {
      const content = readFileSync(file, "utf8");
      expect(content, `${file} must not reference dissolved "flow" slice`).not.toMatch(
        /ensurePageMessages\(\s*["']flow["']\s*\)|\/i18n\/flow\//u,
      );
    }

    // New split slices have 1:1 EN/JA key parity and expected granularity.
    for (const [name, jaSlice, enSlice] of [
      ["usage", jaUsage, enUsage],
      ["commercial-billing", jaCommercialBilling, enCommercialBilling],
      ["run-errors", jaRunErrors, enRunErrors],
      ["error-copy", jaErrorCopy, enErrorCopy],
      ["run-review", jaRunReview, enRunReview],
      ["app-overview", jaAppOverview, enAppOverview],
      ["app-manage", jaAppManage, enAppManage],
      ["app-phone", jaAppPhone, enAppPhone],
    ] as const) {
      expect(Object.keys(jaSlice).sort(), `${name} JA/EN parity`).toEqual(
        Object.keys(enSlice).sort(),
      );
      expect(Object.keys(jaSlice).length, `${name} non-empty`).toBeGreaterThan(0);
    }

    // BillingTab's ErrorBoundary fallback key stays in usage (not lazy commercial-billing).
    expect("billing.commercial.loadError" in jaUsage).toBe(true);
    expect("billing.commercial.loadError" in jaCommercialBilling).toBe(false);

    // 100% lossless full dictionary assembly & strict disjointness across signed-in slices.
    const signedInSlices = [
      jaHome,
      jaAccount,
      jaUsage,
      jaCommercialBilling,
      jaNotifications,
      jaConnections,
      jaRunErrors,
      jaErrorCopy,
      jaRuns,
      jaRunReview,
      jaAppOverview,
      jaAppManage,
      jaAppPhone,
      jaInstall,
    ];
    const seen = new Set<string>();
    for (const slice of signedInSlices) {
      for (const key of Object.keys(slice)) {
        expect(seen.has(key), `duplicate signed-in key: ${key}`).toBe(false);
        seen.add(key);
      }
    }
    const union = new Set([...Object.keys(jaPublic), ...seen]);
    expect([...union].sort()).toEqual(Object.keys(ja).sort());
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());

    // Initial cold scope mapping stays minimal.
    expect(resolveInitialScope("/")).toBe("home");
    expect(resolveInitialScope("/new")).toBe("home");
    expect(resolveInitialScope("/new", "?git=https://example.com/repo")).toBe("install");
    expect(resolveInitialScope("/account")).toBe("account");
    expect(resolveInitialScope("/account/usage")).toBe("billing");
    expect(resolveInitialScope("/runs/run_1")).toBe("runs");
    expect(resolveInitialScope("/apps/cap_1")).toBe("home");
  });

  test("Rank 1: lazy domain components load their matching i18n slices in parallel via routeModule", () => {
    expect(readSrc("views/app/lazy-management.ts")).toContain('ensurePageMessages("app-overview")');

    const appManagePage = readSrc("views/app/AppManagePage.tsx");
    expect(appManagePage).toContain('ensurePageMessages("app-manage")');
    expect(appManagePage).toContain('ensurePageMessages("app-phone")');
    expect(appManagePage).toContain('ensurePageMessages("run-review")');
    expect(appManagePage).toContain('ensurePageMessages("connections")');

    const appManageWorkspace = readSrc("views/app/AppManageWorkspace.tsx");
    expect(appManageWorkspace).toContain('const loadRunReviewMessages = () => ensurePageMessages("run-review");');
    expect(appManageWorkspace).toContain('import("./AppAttentionSection.tsx"), loadRunReviewMessages');
    expect(appManageWorkspace).toContain('import("./AppReviewPanel.tsx"), loadRunReviewMessages');

    const appReviewPanel = readSrc("views/app/AppReviewPanel.tsx");
    expect(appReviewPanel).toContain('ensurePageMessages("run-review")');
    expect(appReviewPanel).toContain('ensurePageMessages("runs")');

    const billingTab = readSrc("views/workspace/tabs/BillingTab.tsx");
    expect(billingTab).toContain('import("../../../components/billing/CommercialBillingPanel.tsx")');
    expect(billingTab).toContain('ensurePageMessages("commercial-billing")');
    expect(billingTab).toContain("export function preloadBillingSubsections()");

    const runView = readSrc("views/runs/RunView.tsx");
    expect(runView).toContain('const loadRunReviewMessages = () => ensurePageMessages("run-review");');
    expect(runView).toContain('const loadErrorCopyMessages = () => ensurePageMessages("error-copy");');
    expect(runView).toContain('import("../../components/run/CostSummary.tsx"), loadRunReviewMessages');
    expect(runView).toContain('import("../../components/run/PlanResourceList.tsx"), loadRunReviewMessages');
    expect(runView).toContain('import("../../components/run/PolicyReasonList.tsx"), loadRunReviewMessages');
    expect(runView).toContain('import("./run-decision-actions.ts"), loadErrorCopyMessages');

    expect(readSrc("views/runs/RunCompletedLaunchSection.tsx")).toContain(
      'routeModule(() => import("../app/AppPhoneSection.tsx"), () => ensurePageMessages("app-phone"))',
    );
    expect(readSrc("views/new/InstallAttemptRunner.tsx")).toContain(
      'routeModule(() => import("../app/AppPhoneSection.tsx"), () => ensurePageMessages("app-phone"))',
    );
    expect(readSrc("views/new/InstallSheet.tsx")).toContain('ensurePageMessages("run-review")');
    expect(readSrc("views/new/install-runner.ts")).toContain('ensurePageMessages("run-review")');
    expect(readSrc("views/new/install-screen.ts")).toContain('ensurePageMessages("run-review")');
  });

  test("Rank 2 CSS finish: BillingCloudUsageSection and BillingTab import zero account-subpages.css and billing-cloud-usage.css scopes .usage-clouds cleanly", () => {
    const cloudUsageTsx = readSrc("views/workspace/tabs/BillingCloudUsageSection.tsx");
    const billingTabTsx = readSrc("views/workspace/tabs/BillingTab.tsx");
    const cloudUsageCss = readSrc("views/workspace/tabs/billing-cloud-usage.css");
    const tokensCss = readSrc("styles/tokens.css");

    expect(cloudUsageTsx).toContain('import "./billing-cloud-usage.css";');
    expect(cloudUsageTsx).not.toContain("account-subpages.css");
    expect(billingTabTsx).not.toContain("account-subpages.css");

    for (const selector of [
      ".usage-clouds .acct-list",
      ".usage-clouds .acct-row",
      ".usage-clouds .acct-row-main",
      ".usage-clouds .acct-row-title",
      ".usage-clouds .acct-row-actions",
    ]) {
      expect(cloudUsageCss).toContain(selector);
    }

    // Zero undefined CSS tokens in billing-cloud-usage.css.
    for (const match of cloudUsageCss.matchAll(/var\((--tg-[a-z0-9-]+)\)/gu)) {
      const token = match[1]!;
      expect(tokensCss, `missing token ${token}`).toContain(`${token}:`);
    }
  });

  test("Ranks 2 / 6 / 9: ShellLayout and index.tsx fire parallel entry preloads for /account/:section, bare /new, /new?..., /apps/:id, and public routes", () => {
    const indexTsx = readSrc("index.tsx");
    const shellLayoutTsx = readSrc("views/account/components/shell/ShellLayout.tsx");

    // Wave 18D: Cold /account/:section parallel preloads moved out of startup
    // `index.tsx` into signed-in `ShellLayout.tsx` (0 bytes / 0 mapDeps on
    // public routes), delegating BillingTab subsections to
    // `BillingTab.preloadBillingSubsections()`.
    expect(indexTsx).not.toContain("preloadColdAccountSection");
    expect(indexTsx).not.toContain("ProfileSection.tsx");
    expect(indexTsx).not.toContain("BillingTab.tsx");
    expect(shellLayoutTsx).toContain("function preloadColdAccountSection(pathname: string)");
    expect(shellLayoutTsx).toContain('import("../../sections/ProfileSection.tsx")');
    expect(shellLayoutTsx).toContain('import("../../../workspace/tabs/BillingTab.tsx")');
    expect(shellLayoutTsx).toContain("mod.preloadBillingSubsections()");
    expect(shellLayoutTsx).not.toContain("CommercialBillingPanel.tsx");
    expect(shellLayoutTsx).not.toContain("BillingCloudUsageSection.tsx");
    expect(shellLayoutTsx).toContain('import("../TakosumiApiKeysCard.tsx")');
    expect(shellLayoutTsx).toContain('import("../NotificationDevicesCard.tsx")');

    // Cold and SPA /new preloads route `?capsule` -> LegacyNewRoute, query-carrying
    // `/new?...` -> InstallDetailView (InstallView + AppInstallPage in parallel,
    // NEVER StorePage), and bare `/new` -> InstallView (InstallView + StorePage).
    expect(indexTsx).toMatch(
      /const InstallView = lazy\(\s*routeModule\(async \(\) => \{\s*const \[mod\] = await Promise\.all\(\[\s*import\("\.\/views\/new\/InstallView\.tsx"\),\s*import\("\.\/views\/new\/StorePage\.tsx"\),\s*\]\);/u,
    );
    expect(indexTsx).toMatch(
      /const InstallDetailView = page\(async \(\) => \{\s*const \[mod\] = await Promise\.all\(\[\s*import\("\.\/views\/new\/InstallView\.tsx"\),\s*import\("\.\/views\/new\/AppInstallPage\.tsx"\),\s*\]\);\s*return mod;\s*\}, "install"\);/u,
    );
    expect(indexTsx).not.toContain("Object.assign(NewRoute");
    expect(indexTsx).not.toContain('void preload(() => import("./views/new/StorePage.tsx"))');
    const preloadNewStart = indexTsx.indexOf("function preloadNewRoute(");
    const preloadNewEnd = indexTsx.indexOf("function legacyWorkspaceSettingsTarget");
    expect(preloadNewStart).toBeGreaterThan(-1);
    expect(preloadNewEnd).toBeGreaterThan(preloadNewStart);
    const preloadNewBlock = indexTsx.slice(preloadNewStart, preloadNewEnd);
    expect(preloadNewBlock).toContain("function preloadNewRoute({ location }: RoutePreloadFuncArgs)");
    expect(preloadNewBlock).toContain('if (typeof navigator !== "undefined" && navigator.onLine === false) return;');
    expect(preloadNewBlock).toContain('if (new URLSearchParams(location.search).has("capsule")) {');
    expect(preloadNewBlock).toContain("void LegacyNewRoute.preload().catch(() => {});");
    expect(preloadNewBlock).toContain("const target = location.search ? InstallDetailView : InstallView;");
    expect(preloadNewBlock).toContain("void target.preload().catch(() => {});");
    expect(preloadNewBlock).not.toContain("StorePage");
    expect(preloadNewBlock).not.toContain("InstallView.preload()");
    expect(indexTsx).toContain('<Route path="/new" component={NewRoute} preload={preloadNewRoute} />');
    expect(indexTsx).toMatch(
      /new:\s*!window\.location\.search\s*\?\s*InstallView\s*:\s*new URLSearchParams\(window\.location\.search\)\.has\("capsule"\)\s*\?\s*LegacyNewRoute\s*:\s*InstallDetailView,/u,
    );

    // Cold /apps/:id (non-launch) fires AppManagePage.preload() + ensurePageMessages("app-overview") in parallel.
    expect(indexTsx).toContain("if (screen === AppManagement && !isAppLaunchEntry(window.location)) {");
    expect(indexTsx).toContain("void preload(() => AppManagePage.preload()).catch(() => {});");
    expect(indexTsx).toContain('void ensurePageMessages("app-overview").catch(() => {});');
    expect(indexTsx).toContain('withPageMessageScope("app-overview", () => AppManagePage.preload())');
  });

  test("Rank 8 part 2: control-api-core.ts sheds single-domain functions with 100% barrel identity parity and install-return-context stays app-url-free", () => {
    const coreSrc = readSrc("lib/control-api-core.ts");
    for (const extracted of [
      "export async function getWorkspaceBilling(",
      "export async function listWorkspaceUsagePage(",
      "export async function listPersonalUsagePage(",
      "export async function listActivity(",
      "export async function acknowledgeNotificationsOnServer(",
      "export async function submitBoundedControlWrite(",
      "export function isMutationOutcomeUnknown(",
      "export async function createWorkspace(",
      "export async function getWorkspace(",
      "export async function listMembers(",
      "export async function getCapsuleProviderBindingSet(",
    ]) {
      expect(coreSrc, `control-api-core.ts must not define ${extracted}`).not.toContain(extracted);
    }

    // Public re-exports on control-api.ts match the new domain modules by reference identity.
    expect(controlApi.getWorkspaceBilling).toBe(controlApiUsage.getWorkspaceBilling);
    expect(controlApi.listWorkspaceUsagePage).toBe(controlApiUsage.listWorkspaceUsagePage);
    expect(controlApi.listPersonalUsagePage).toBe(controlApiUsage.listPersonalUsagePage);
    expect(controlApi.listActivity).toBe(controlApiNotifications.listActivity);
    expect(controlApi.acknowledgeNotificationsOnServer).toBe(
      controlApiNotifications.acknowledgeNotificationsOnServer,
    );
    expect(controlApi.createWorkspace).toBe(controlApiWrite.createWorkspace);
    expect(controlApi.getWorkspace).toBe(controlApiAppsRead.getWorkspace);
    expect(controlApi.listMembers).toBe(controlApiAppsRead.listMembers);
    expect(controlApi.getCapsuleProviderBindingSet).toBe(
      controlApiAppsRead.getCapsuleProviderBindingSet,
    );

    // install-return-context defines PROVIDER_CONNECTIONS_PATH directly so public /sign-in never edges into shell-tools.
    const returnCtx = readSrc("lib/install-return-context.ts");
    expect(returnCtx).toContain('export const PROVIDER_CONNECTIONS_PATH = "/connections";');
    expect(returnCtx).not.toContain('from "./app-url.ts"');
  });

  test("Rank 10: vite.config.ts registers split modules in moduleSideEffects, disables modulePreload polyfill, consolidates micro-chunks, and isolates public routes", () => {
    const viteConfig = readDashboard("vite.config.ts");

    expect(viteConfig).toMatch(/modulePreload:\s*\{\s*polyfill:\s*false\b/u);

    // Verify the actual moduleSideEffects regex marks every new split module side-effect-free
    // while keeping control-api-core.ts (which registers session reset) side-effectful.
    const mseMatch = viteConfig.match(/moduleSideEffects:\s*\(id\)\s*=>\s*!\/(.+?)\/u\.test\(id\)/u);
    expect(mseMatch).not.toBeNull();
    const mseRegex = new RegExp(mseMatch![1]!, "u");
    for (const moduleName of [
      "control-api-connections-read.ts",
      "control-api-connections-manage.ts",
      "control-api-runs-read.ts",
      "control-api-runs-manage.ts",
      "control-api-usage.ts",
      "control-api-notifications.ts",
      "control-api-write.ts",
      "tcs-detail.ts",
      "tcs-listing-identity.ts",
      "tcs-servers-manage.ts",
      "app-links.ts",
    ]) {
      expect(
        mseRegex.test(`/repo/dashboard/src/lib/${moduleName}`),
        `moduleSideEffects must mark ${moduleName} side-effect-free`,
      ).toBe(true);
    }
    expect(mseRegex.test("/repo/dashboard/src/lib/control-api-core.ts")).toBe(false);

    // Universal zero-dep startup consolidation (keeping sources.ts, api-surface.ts,
    // and credential-query.ts out of startup so public routes never pull provider-env-rules
    // or server/credential tables).
    const startupStart = viteConfig.indexOf('name: "startup"');
    const startupEnd = viteConfig.indexOf('name: "hosted-login"');
    expect(startupStart).toBeGreaterThan(-1);
    expect(startupEnd).toBeGreaterThan(startupStart);
    const startupGroup = viteConfig.slice(startupStart, startupEnd);
    expect(startupGroup).toContain("LogoMark");
    expect(startupGroup).toContain("safe-link");
    expect(startupGroup).not.toContain("sources");
    expect(startupGroup).not.toContain("api-surface");
    expect(startupGroup).not.toContain("rolldown");

    // Signed-in-only leaves stay out of public startup and fold cleanly into their owning groups.
    const shellToolsStart = viteConfig.indexOf('name: "shell-tools"');
    const shellToolsEnd = viteConfig.indexOf('name: "error-copy"');
    expect(shellToolsStart).toBeGreaterThan(-1);
    expect(shellToolsEnd).toBeGreaterThan(shellToolsStart);
    const shellToolsGroup = viteConfig.slice(shellToolsStart, shellToolsEnd);
    expect(shellToolsGroup).toContain("circle-user-round");
    expect(shellToolsGroup).toContain("app-url");
    expect(shellToolsGroup).not.toContain("LogoMark");

    // Single unified `controls` group excludes `log-in` and `arrow-right` so
    // Hosted and Standalone /sign-in never statically pull `controls`.
    expect(viteConfig.match(/name:\s*"controls"/gu)?.length).toBe(1);
    const controlsStart = viteConfig.indexOf('name: "controls"');
    const controlsEnd = viteConfig.indexOf('name: "install-return-context"');
    expect(controlsStart).toBeGreaterThan(-1);
    expect(controlsEnd).toBeGreaterThan(controlsStart);
    const controlsGroup = viteConfig.slice(controlsStart, controlsEnd);
    expect(controlsGroup).toContain("RelativeTime\\.tsx");
    expect(controlsGroup).toContain("icons\\/(?:log-in|arrow-right)");

    // store-catalogue no longer owns contract/sources.ts and must stay free of tcs-listing-identity.ts.
    const storeCatStart = viteConfig.indexOf('name: "store-catalogue"');
    const storeCatEnd = viteConfig.indexOf('name: "open-routing"');
    expect(storeCatStart).toBeGreaterThan(-1);
    expect(storeCatEnd).toBeGreaterThan(storeCatStart);
    const storeCatGroup = viteConfig.slice(storeCatStart, storeCatEnd);
    expect(storeCatGroup).not.toContain("sources");
    expect(storeCatGroup).not.toContain("listing-identity");

    // Barrel compatibility for extracted TCS identity and telemetry helpers.
    expect(tcsClient.splitTcsListingId).toBe(tcsListingIdentity.splitTcsListingId);
    expect(tcsClient.tcsListingIdentity).toBe(tcsListingIdentity.tcsListingIdentity);
    expect(tcsClient.recordTcsListingEvent).toBe(tcsDetail.recordTcsListingEvent);

    // Shared Store-detail/meta loaders own the single routeModule instances for
    // AppInstallStoreMeta and tcs-detail; neither InstallView nor AppInstallPage
    // instantiates duplicate loaders or statically imports Store UI/catalogue code.
    const installStoreLoaders = readSrc("views/new/install-store-loaders.ts");
    const installView = readSrc("views/new/InstallView.tsx");
    const appInstallPage = readSrc("views/new/AppInstallPage.tsx");
    expect(installStoreLoaders).toContain('routeModule(() => import("./AppInstallStoreMeta.tsx"))');
    expect(installStoreLoaders).toContain('routeModule(() => import("../../lib/tcs-detail.ts"))');
    expect(installStoreLoaders).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s*"(?:\.\/AppInstallStoreMeta\.tsx|\.\.\/\.\.\/lib\/tcs-(?:detail|client)\.ts|\.\.\/store\/(?:StoreListingDetails\.tsx|store-labels\.ts))"/mu);

    for (const [label, source] of [
      ["InstallView.tsx", installView],
      ["AppInstallPage.tsx", appInstallPage],
    ] as const) {
      expect(source, `${label} must use shared install-store-loaders`).toContain(
        'from "./install-store-loaders.ts"',
      );
      expect(source, `${label} must not instantiate duplicate AppInstallStoreMeta routeModule`).not.toContain(
        'routeModule(() => import("./AppInstallStoreMeta.tsx"))',
      );
      expect(source, `${label} must not instantiate duplicate tcs-detail routeModule`).not.toContain(
        'routeModule(() => import("../../lib/tcs-detail.ts"))',
      );
    }

    expect(appInstallPage).not.toContain("StoreListingDetails.tsx");
    expect(appInstallPage).not.toContain("store-labels.ts");
    expect(appInstallPage).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s*"\.\.\/\.\.\/lib\/tcs-client\.ts"/mu);
    expect(appInstallPage).toContain('from "../../lib/tcs-listing-identity.ts"');
    expect(appInstallPage).toContain("peekStoreMeta() ?? storeMetaResource.latest");
    expect(appInstallPage).not.toContain("storeMetaResource()");
    expect(appInstallPage).toContain("Boolean(storeMeta()?.StoreRating)");

    expect(viteConfig).toContain("icons\\/(?:log-in|arrow-right)");
    expect(viteConfig).toContain("current-resource-inventory\\.ts");
    expect(viteConfig).toContain("recipe-presentation-text\\.ts");
    expect(viteConfig).toContain("run-cancel|initial-plan-retry|run-group-links|run-approval");
    expect(viteConfig).toContain("install-configs\\.ts");
  });

  test("Rank 10 built dist closure: public /sign-in, handoff, /legal/*, StorePage, InstallView, and AppInstallPage stay isolated", () => {
    const assetsDir = resolve(root, "dashboard/dist/assets");
    if (!existsSync(assetsDir)) return;
    const files = readdirSync(assetsDir).filter((file) => file.endsWith(".js"));
    const transpiler = new Bun.Transpiler({ loader: "js" });

    const walkStaticImportGraph = (entry: string): string[] => {
      const visited = new Set<string>();
      const queue = [entry];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);
        const src = readFileSync(resolve(assetsDir, current), "utf8");
        for (const imp of transpiler.scanImports(src)) {
          if (imp.kind === "import-statement" && imp.path.startsWith("./") && imp.path.endsWith(".js")) {
            const target = basename(imp.path);
            if (!visited.has(target)) queue.push(target);
          }
        }
      }
      visited.delete(entry);
      return [...visited].sort();
    };

    const assertNoStaticLeaks = (
      entryPrefix: string,
      banned: readonly string[],
      reason: string,
    ) => {
      const matches = files.filter((file) => file.startsWith(entryPrefix));
      expect(matches.length, `expected built chunk matching ${entryPrefix}*.js`).toBeGreaterThan(0);
      for (const chunk of matches) {
        const closure = walkStaticImportGraph(chunk);
        const leaks = closure.filter((dep) =>
          banned.some((prefix) => dep.startsWith(prefix)),
        );
        expect(
          { chunk, leaks, closure },
          `${chunk} must have zero transitive static edges to ${reason}`,
        ).toEqual(expect.objectContaining({ leaks: [] }));
      }
    };

    const publicBanned = [
      "store-catalogue-",
      "shell-tools-",
      "control-api-core-",
      "session-",
      "controls-",
    ];

    // contract/app-handoff.ts is now folded into install-return-context-*.js (0 separate app-handoff-*.js).
    expect(files.filter((file) => file.startsWith("app-handoff-"))).toEqual([]);
    for (const prefix of [
      "install-return-context-",
      "SignInView-",
      "StandaloneSignInMethods-",
      "LegalView-",
    ]) {
      assertNoStaticLeaks(prefix, publicBanned, "signed-in/store chunks");
    }

    // Plain Git URL installs (`AppInstallPage-*.js`) and the `/new` route shell
    // (`InstallView-*.js`) must have zero transitive static edges to Store chunks.
    const installStoreBanned = [
      "store-catalogue-",
      "StorePage-",
      "StoreListingDetails-",
      "AppInstallStoreMeta-",
      "tcs-detail-",
    ];
    assertNoStaticLeaks("AppInstallPage-", installStoreBanned, "store chunks");
    assertNoStaticLeaks("InstallView-", installStoreBanned, "store chunks");

    // Store browse (`StorePage-*.js`) must have zero transitive static edges to
    // Store-detail / AppInstallPage chunks.
    assertNoStaticLeaks(
      "StorePage-",
      [
        "tcs-detail-",
        "AppInstallStoreMeta-",
        "StoreListingDetails-",
        "AppInstallPage-",
      ],
      "store detail / install page chunks",
    );
  });

  test("Rank 10 Store loader dedupe/retry and createResource.latest Suspense continuity", async () => {
    // 1. Direct shared loader dedupe + offline retry recovery (no poisoned cache).
    expect(peekStoreMeta()).toBeUndefined();
    const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: false },
      configurable: true,
      writable: true,
    });
    try {
      await expect(ensureTcsDetail()).rejects.toBeInstanceOf(OfflineRouteError);
    } finally {
      if (prevNavigatorDesc) {
        Object.defineProperty(globalThis, "navigator", prevNavigatorDesc);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
    const inflightA = ensureTcsDetail();
    const inflightB = ensureTcsDetail();
    expect(inflightA).toBe(inflightB);
    const [modA, modB] = await Promise.all([inflightA, inflightB]);
    expect(modA).toBe(modB);
    expect(modA.fetchTcsListing).toBe(tcsDetail.fetchTcsListing);
    expect(await ensureTcsDetail()).toBe(modA);

    // 2. SolidJS createResource.latest + catch(() => null) + peekStoreMeta():
    // cold load suspends <Suspense> (0 CLS), failed initial load settles cleanly
    // into fallback, Retry via refetch() does NOT re-enter <Suspense> and
    // reactively updates when loaded, and warm peekStoreMeta() skips suspense.
    const solid = await import(
      resolve(root, "dashboard/node_modules/solid-js/dist/solid.js")
    );
    const flush = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    };

    type MockMeta = { readonly label: string };
    const deferreds: {
      readonly resolve: (value: MockMeta) => void;
      readonly reject: (reason?: unknown) => void;
    }[] = [];
    let cached: MockMeta | undefined;
    const peek = () => cached;
    const ensure = () =>
      new Promise<MockMeta>((resolvePromise, rejectPromise) => {
        deferreds.push({ resolve: resolvePromise, reject: rejectPromise });
      }).then((mod) => {
        cached = mod;
        return mod;
      });

    const suspenseStates: unknown[] = [];
    const seenMeta: string[] = [];
    let refetchMeta!: () => unknown;
    let disposeCold!: () => void;

    solid.createRoot((dispose: () => void) => {
      disposeCold = dispose;
      const [resource, { refetch }] = solid.createResource(
        () => (!peek() ? true : false),
        () => ensure().catch(() => null),
      );
      refetchMeta = refetch;
      const storeMeta = () => peek() ?? resource.latest;
      const view = solid.Suspense({
        fallback: "FALLBACK",
        get children() {
          solid.createRenderEffect(() => {
            seenMeta.push(storeMeta()?.label ?? "fallback");
          });
          return "PAGE";
        },
      }) as () => unknown;
      solid.createRenderEffect(() => {
        suspenseStates.push(view());
      });
    });

    try {
      await flush();
      // Cold load suspends until initial fetch settles.
      expect(suspenseStates).toEqual(["FALLBACK"]);
      expect(deferreds.length).toBe(1);

      // Initial failure settles to `null`, exiting Suspense in fallback mode.
      deferreds[0]!.reject(new Error("offline"));
      await flush();
      expect(suspenseStates).toEqual(["FALLBACK", "PAGE"]);
      expect(seenMeta[seenMeta.length - 1]).toBe("fallback");

      // Retry (even if failing again) never re-enters Suspense.
      refetchMeta();
      await flush();
      expect(suspenseStates).toEqual(["FALLBACK", "PAGE"]);
      deferreds[1]!.reject(new Error("still offline"));
      await flush();
      expect(suspenseStates).toEqual(["FALLBACK", "PAGE"]);

      // Subsequent Retry succeeds without re-suspending and reactively updates.
      refetchMeta();
      await flush();
      expect(suspenseStates).toEqual(["FALLBACK", "PAGE"]);
      deferreds[2]!.resolve({ label: "StoreMetaReady" });
      await flush();
      expect(suspenseStates).toEqual(["FALLBACK", "PAGE"]);
      expect(seenMeta[seenMeta.length - 1]).toBe("StoreMetaReady");
    } finally {
      disposeCold();
    }

    // Warm visit (peekStoreMeta() already cached): zero fetch, zero Suspense.
    const warmStates: unknown[] = [];
    const warmSeen: string[] = [];
    let warmFetchCount = 0;
    let disposeWarm!: () => void;
    solid.createRoot((dispose: () => void) => {
      disposeWarm = dispose;
      const [resource] = solid.createResource(
        () => (!peek() ? true : false),
        () => {
          warmFetchCount++;
          return ensure().catch(() => null);
        },
      );
      const storeMeta = () => peek() ?? resource.latest;
      const view = solid.Suspense({
        fallback: "FALLBACK",
        get children() {
          solid.createRenderEffect(() => {
            warmSeen.push(storeMeta()?.label ?? "fallback");
          });
          return "PAGE";
        },
      }) as () => unknown;
      solid.createRenderEffect(() => {
        warmStates.push(view());
      });
    });
    try {
      await flush();
      expect(warmFetchCount).toBe(0);
      expect(warmStates).toEqual(["PAGE"]);
      expect(warmSeen).toEqual(["StoreMetaReady"]);
    } finally {
      disposeWarm();
    }
  });
});
