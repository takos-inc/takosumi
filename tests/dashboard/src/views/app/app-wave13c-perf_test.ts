/**
 * Wave 13C regressions for:
 * 1. Cold `/` Home & cross-route `git-plan-reconcile` de-tangle (`safeInstalledAppIcon`
 *    in `safe-app-icon.ts` delegating to `contract/safe-link.ts`, offline-safe
 *    `routeModule`-wrapped `control-api-apps-read.ts` in `home-apps.ts` and
 *    `HomeInstallTile.tsx`, offline-safe `routeModule`-wrapped `git-plan-reconcile.ts`
 *    with pure fallback delays in `control-api-apps-read.ts`, per-key Solid signal
 *    map replacing `solid-js/store` in `AppListView.tsx`, and `settledOrUndefined`
 *    in `IncomingOwnershipTransfers.tsx`).
 * 2. `/apps/:id` transitive JS de-tangle (`getCapsuleConfigurationContext` in
 *    `control-api-apps-read.ts`, `app-url.ts` owning `installAttemptHref`,
 *    synchronous `capsule-list-reset.ts` bridge, `routeModule`-wrapped
 *    `control-api-apps-manage.ts`, `control-api-runs.ts`, and `notifications.ts`
 *    with post-load `isCurrent()` guards and `chunkLoadErrorMessage` handling, and
 *    zero `re-adoption-inputs.ts` import) plus Auditor R robustness fixes.
 * 3. Account `ProfileSection.tsx` synchronous `install-handler.ts` backed by
 *    zero-dep `contract/app-handoff-constants.ts` & `control-api-core.ts`.
 * 4. `/apps/:id` Overview i18n scope slimming (`SCOPE_SLICES.app = ["home", "flow", "app"]`,
 *    15 app-only uninstall keys moved from `connections` -> `app`, lazy
 *    `ensurePageMessages("connections")` on Settings/Version/ReAdoption/Sharing).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as contractRoot from "../../../../../contract/index.ts";
import * as appHandoffContract from "../../../../../contract/app-handoff.ts";
import * as appHandoffConstants from "../../../../../contract/app-handoff-constants.ts";
import * as controlApi from "../../../../../dashboard/src/lib/control-api.ts";
import * as controlApiCore from "../../../../../dashboard/src/lib/control-api-core.ts";
import * as controlApiApps from "../../../../../dashboard/src/lib/control-api-apps.ts";
import * as controlApiAppsRead from "../../../../../dashboard/src/lib/control-api-apps-read.ts";
import * as controlApiAppsManage from "../../../../../dashboard/src/lib/control-api-apps-manage.ts";
import { safeInstalledAppIcon } from "../../../../../dashboard/src/lib/safe-app-icon.ts";
import {
  clearLoadedCapsuleListCache,
  registerCapsuleListCacheClear,
} from "../../../../../dashboard/src/lib/capsule-list-reset.ts";
import { ControlApiError } from "../../../../../dashboard/src/lib/control-api-error.ts";
import { friendlyError } from "../../../../../dashboard/src/lib/error-copy.ts";
import {
  installAttemptHref as libInstallAttemptHref,
  reinstallHref as libReinstallHref,
} from "../../../../../dashboard/src/lib/app-links.ts";
import { installAttemptHref as urlInstallAttemptHref } from "../../../../../dashboard/src/lib/app-url.ts";
import {
  reAdoptionRevisionFromApp as libReAdoptionRevisionFromApp,
  reAdoptionRevisionFromError as libReAdoptionRevisionFromError,
} from "../../../../../dashboard/src/lib/re-adoption-inputs.ts";
import { isSettled, settledValue } from "../../../../../dashboard/src/lib/app-page.ts";
import { hasCredentialQueryParams } from "../../../../../contract/safe-link.ts";
import { enAppManage } from "../../../../../dashboard/src/i18n/app-manage/en.ts";
import { jaAppManage } from "../../../../../dashboard/src/i18n/app-manage/ja.ts";
import { enAppOverview } from "../../../../../dashboard/src/i18n/app-overview/en.ts";
import { jaAppOverview } from "../../../../../dashboard/src/i18n/app-overview/ja.ts";
import { enConnections } from "../../../../../dashboard/src/i18n/connections/en.ts";
import { jaConnections } from "../../../../../dashboard/src/i18n/connections/ja.ts";
import { enHome } from "../../../../../dashboard/src/i18n/home/en.ts";
import { jaHome } from "../../../../../dashboard/src/i18n/home/ja.ts";
import { createI18nLoader, SCOPE_SLICES, type SliceLoaders } from "../../../../../dashboard/src/i18n/loader.ts";
import type { Locale, PartialDictionary } from "../../../../../dashboard/src/i18n/runtime.ts";
import { setLocale, t } from "../../../../../dashboard/src/i18n/index.ts";
import type { CapsuleAppView } from "../../../../../dashboard/src/lib/control-api-core.ts";

const root = resolve(import.meta.dir, "../../../../../dashboard/src");
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8");

type SolidModule = typeof import("solid-js");

async function loadSolid(): Promise<SolidModule> {
  return (await import(
    resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
  )) as unknown as SolidModule;
}

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
};

const transpile = (source: string) =>
  new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(source);

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`boundary not found: ${start} -> ${end}`);
  return source.slice(from, to);
}

describe("Wave 13C.1: Cold Home & cross-route git-plan-reconcile de-tangle", () => {
  test("safeInstalledAppIcon lives in safe-app-icon.ts using contract/safe-link.ts, drops duplicated denylist from control-api-core.ts, and stays re-exported identically", () => {
    const coreSource = read("lib/control-api-core.ts");
    const safeIconSource = read("lib/safe-app-icon.ts");

    expect(coreSource).not.toContain("CREDENTIAL_QUERY_NAMES");
    expect(coreSource).not.toContain("hasCredentialQueryParam");
    expect(coreSource).not.toContain("safeInstalledAppIcon");
    expect("safeInstalledAppIcon" in controlApiCore).toBe(false);

    expect(safeIconSource).toContain('import { hasCredentialQueryParams } from "takosumi-contract";');
    expect(safeIconSource).not.toContain("CREDENTIAL_QUERY_NAMES");
    expect(controlApiAppsRead.safeInstalledAppIcon).toBe(safeInstalledAppIcon);
    expect(controlApiApps.safeInstalledAppIcon).toBe(safeInstalledAppIcon);
    expect(controlApi.safeInstalledAppIcon).toBe(safeInstalledAppIcon);

    // Valid HTTPS URLs without credentials pass.
    expect(safeInstalledAppIcon("https://cdn.example.test/icon.png?v=2")).toBe(
      "https://cdn.example.test/icon.png?v=2",
    );
    // Non-HTTPS, embedded credentials, non-strings, and malformed URLs fail closed.
    for (const bad of [
      undefined,
      null,
      123,
      "",
      "http://cdn.example.test/icon.png",
      "javascript:alert(1)",
      "https://user:pass@cdn.example.test/icon.png",
      "https://user@cdn.example.test/icon.png",
      "not-a-url",
    ]) {
      expect(safeInstalledAppIcon(bad)).toBeUndefined();
    }
    // Every credential query param checked by contract/safe-link.ts is rejected identically.
    for (const query of [
      "token=secret",
      "access_token=abc",
      "api_key=k",
      "X-Amz-Signature=sig",
      "X-Goog-Credential=c",
      "password=p",
      "client_secret=s",
      "token=",
      "v=1&theme=dark",
    ]) {
      const url = `https://cdn.example.test/icon.png?${query}`;
      const expected = hasCredentialQueryParams(new URL(url).searchParams) ? undefined : url;
      expect({ query, result: safeInstalledAppIcon(url) }).toEqual({
        query,
        result: expected,
      });
    }
  });

  test("Home modules drop control-api barrel, solid-js/store, and wrap lazy control-api-apps-read / git-plan-reconcile imports in routeModule", () => {
    const installActivityLink = read("lib/install-activity-link.ts");
    const homeApps = read("lib/home-apps.ts");
    const homeInstallTile = read("views/apps/HomeInstallTile.tsx");
    const appsRead = read("lib/control-api-apps-read.ts");
    const appList = read("views/apps/AppListView.tsx");
    const transfers = read("views/apps/IncomingOwnershipTransfers.tsx");

    // install-activity-link.ts imports safeInstalledAppIcon from safe-app-icon.ts and drops control-api.ts barrel.
    expect(installActivityLink).toContain('import { safeInstalledAppIcon } from "./safe-app-icon.ts";');
    expect(installActivityLink).not.toContain('from "./control-api.ts"');

    // home-apps.ts imports safeInstalledAppIcon from safe-app-icon.ts and wraps control-api-app-view in routeModule.
    expect(homeApps).toContain('import { safeInstalledAppIcon } from "./safe-app-icon.ts";');
    expect(homeApps).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\/control-api-apps-read\.ts"/mu);
    expect(homeApps).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\/control-api-app-view\.ts"/mu);
    expect(homeApps).toContain('const loadAppViewApi = routeModule(() => import("./control-api-app-view.ts"));');
    expect(homeApps).toContain("const { getCapsuleApp } = await loadAppViewApi();");

    // HomeInstallTile.tsx imports safeInstalledAppIcon from safe-app-icon.ts and wraps control-api-app-view in routeModule.
    expect(homeInstallTile).toContain('import { safeInstalledAppIcon } from "../../lib/safe-app-icon.ts";');
    expect(homeInstallTile).not.toContain('from "../../lib/control-api.ts"');
    expect(homeInstallTile).toContain(
      'const loadAppViewApi = routeModule(() => import("../../lib/control-api-app-view.ts"));',
    );
    expect(homeInstallTile).toContain("void loadAppViewApi()");
    expect(homeInstallTile).not.toContain('void import("../../lib/control-api-app-view.ts")');

    // control-api-apps-read.ts wraps git-plan-reconcile.ts in routeModule with pure offline fallback delays.
    expect(appsRead).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\/git-plan-reconcile\.ts"/mu);
    expect(appsRead).toContain('import type { ResolvedGitPlanPollCadence } from "./git-plan-reconcile.ts";');
    expect(appsRead).toContain('const loadGitPlanReconcile = routeModule(() => import("./git-plan-reconcile.ts"));');
    expect(appsRead).toContain("const FALLBACK_TRANSIENT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;");
    expect(appsRead).not.toContain('await import("./git-plan-reconcile.ts")');

    // AppListView.tsx drops solid-js/store in favor of per-key Signal map.
    expect(appList).not.toContain('from "solid-js/store"');
    expect(appList).toContain("const screenDetailSignals = new Map<string, Signal<ScreenDetail | undefined>>();");

    // IncomingOwnershipTransfers.tsx delegates to settledOrUndefined without untrack.
    expect(transfers).toContain('import { settledOrUndefined } from "../../lib/resource-read.ts";');
    expect(transfers).toContain("const incoming = () => settledOrUndefined(transfers);");
    expect(transfers).not.toContain("untrack(");
  });

  test("retryTransientControlRead falls back cleanly to [1000, 2000, 4000] delays while offline without poisoning the module cache", async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: false },
      configurable: true,
      writable: true,
    });
    const observedDelays: number[] = [];
    let attempts = 0;
    try {
      const value = await controlApiAppsRead.retryTransientControlRead(
        {},
        async () => {
          attempts += 1;
          if (attempts < 4) throw new TypeError("offline");
          return "recovered";
        },
        {
          minDelayMs: 250,
          maxDelayMs: 2_000,
          jitter: () => 0.5,
          wait: async (ms) => {
            observedDelays.push(ms);
          },
        },
      );
      expect(value).toBe("recovered");
      expect(attempts).toBe(4);
      expect(observedDelays).toEqual([1_000, 2_000, 4_000]);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "navigator", originalDescriptor);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });

  test("per-key Solid signal map updates only the affected tile in O(1)", async () => {
    const solid = await loadSolid();
    type Detail = { readonly state: string };

    const harness = solid.createRoot((dispose) => {
      const [screens, setScreens] = solid.createSignal(new Map<string, { readonly detail?: Detail }>());
      const screenDetailSignals = new Map<string, [() => Detail | undefined, (v: Detail | undefined) => void]>();
      const getSignal = (id: string) => {
        let sig = screenDetailSignals.get(id);
        if (!sig) {
          const [read, write] = solid.createSignal<Detail | undefined>(undefined);
          sig = [read, write];
          screenDetailSignals.set(id, sig);
        }
        return sig;
      };
      const readDetail = (id: string) => getSignal(id)[0]();
      const writeDetail = (id: string, detail: Detail | undefined) => {
        const sig = screenDetailSignals.get(id);
        if (sig) sig[1](detail);
        else if (detail !== undefined) {
          const [read, write] = solid.createSignal<Detail | undefined>(detail);
          screenDetailSignals.set(id, [read, write]);
        }
      };

      let prev = new Map<string, { readonly detail?: Detail }>();
      solid.createEffect(() => {
        const current = screens();
        const previous = prev;
        prev = current;
        solid.batch(() => {
          for (const id of previous.keys()) {
            if (!current.has(id)) writeDetail(id, undefined);
          }
          for (const [id, entry] of current) {
            if (previous.get(id) !== entry) writeDetail(id, entry.detail);
          }
        });
      });

      let tileAComputes = 0;
      let tileBComputes = 0;
      const tileA = solid.createMemo(() => {
        tileAComputes += 1;
        return readDetail("cap_a")?.state;
      });
      const tileB = solid.createMemo(() => {
        tileBComputes += 1;
        return readDetail("cap_b")?.state;
      });

      return {
        setScreens,
        tileA,
        tileB,
        counts: () => ({ a: tileAComputes, b: tileBComputes }),
        dispose,
      };
    });

    try {
      expect(harness.tileA()).toBeUndefined();
      expect(harness.tileB()).toBeUndefined();
      const initial = harness.counts();

      // Updating cap_a recomputes ONLY tileA, never tileB.
      const m1 = new Map([["cap_a", { detail: { state: "ready" } }]]);
      harness.setScreens(m1);
      expect(harness.tileA()).toBe("ready");
      expect(harness.tileB()).toBeUndefined();
      expect(harness.counts()).toEqual({ a: initial.a + 1, b: initial.b });

      // Adding cap_b recomputes ONLY tileB, never tileA.
      const m2 = new Map(m1).set("cap_b", { detail: { state: "update_available" } });
      harness.setScreens(m2);
      expect(harness.tileA()).toBe("ready");
      expect(harness.tileB()).toBe("update_available");
      expect(harness.counts()).toEqual({ a: initial.a + 1, b: initial.b + 1 });

      // Clearing screens resets both tiles cleanly.
      harness.setScreens(new Map());
      expect(harness.tileA()).toBeUndefined();
      expect(harness.tileB()).toBeUndefined();
    } finally {
      harness.dispose();
    }
  });
});

describe("Wave 13C.2: /apps/:id transitive JS de-tangle and Auditor R fixes", () => {
  test("getCapsuleConfigurationContext lives in control-api-apps-read.ts and stays re-exported everywhere", () => {
    expect(controlApiAppsManage.getCapsuleConfigurationContext).toBe(
      controlApiAppsRead.getCapsuleConfigurationContext,
    );
    expect(controlApiApps.getCapsuleConfigurationContext).toBe(
      controlApiAppsRead.getCapsuleConfigurationContext,
    );
    expect(controlApi.getCapsuleConfigurationContext).toBe(
      controlApiAppsRead.getCapsuleConfigurationContext,
    );

    const reads = read("views/app/app-management-reads.ts");
    expect(reads).toContain('from "../../lib/control-api-apps-read.ts"');
    expect(reads).not.toContain('from "../../lib/control-api-apps.ts"');
  });

  test("AppPage, AppManagePage, and AppManageWorkspace use app-url.ts/capsule-list-reset.ts, keep zero bare import() calls, and guard post-load mutations with isCurrent()", () => {
    const appPage = read("views/app/AppPage.tsx");
    const page = read("views/app/AppManagePage.tsx");
    const workspace = read("views/app/AppManageWorkspace.tsx");
    const capsuleListReset = read("lib/capsule-list-reset.ts");
    const capsuleList = read("lib/capsule-list.ts");

    // installAttemptHref lives in zero-dep app-url.ts and is re-exported identically by app-links.ts.
    expect(urlInstallAttemptHref).toBe(libInstallAttemptHref);
    expect(urlInstallAttemptHref("gip_0123456789abcdef")).toBe("/new?installPlan=gip_0123456789abcdef");
    expect(() => urlInstallAttemptHref("bad")).toThrow(TypeError);

    // capsule-list-reset.ts is zero-dep and fires registered cache clears synchronously.
    expect(capsuleListReset).not.toMatch(/^\s*import\s/mu);
    expect(capsuleList).toContain("registerCapsuleListCacheClear(clearCapsuleListCache);");
    const cleared: Array<string | undefined> = [];
    const unregister = registerCapsuleListCacheClear((ws) => cleared.push(ws));
    try {
      clearLoadedCapsuleListCache("ws_sync");
      expect(cleared).toEqual(["ws_sync"]);
    } finally {
      unregister();
    }

    expect(appPage).toContain('from "../../lib/app-url.ts"');
    expect(appPage).not.toContain("app-links.ts");

    expect(page).toContain('from "../../lib/app-url.ts"');
    expect(workspace).toContain('from "../../lib/app-url.ts"');
    expect(workspace).toContain("installAttemptHref");
    expect(workspace).toContain('import { clearLoadedCapsuleListCache } from "../../lib/capsule-list-reset.ts";');
    expect(workspace).toContain('from "../../lib/control-api-apps-read.ts"');
    for (const src of [page, workspace]) {
      expect(src).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/control-api-apps\.ts"/mu);
      expect(src).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/control-api-apps-manage\.ts"/mu);
      expect(src).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/control-api-runs\.ts"/mu);
      expect(src).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/notifications\.ts"/mu);
      expect(src).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/capsule-list\.ts"/mu);
      expect(src).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/re-adoption-inputs\.ts"/mu);
      expect(src).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/app-links\.ts"/mu);
      expect(src).not.toContain("capsule-list.ts");
      expect(src).not.toContain("app-links.ts");
      // Every runtime dynamic import goes through routeModule (zero bare import()).
      const runtimeImportCalls = [...src.matchAll(/(?<!typeof )import\(/gu)].length;
      const routeModuleWrapped = [...src.matchAll(/routeModule\(\(\) => import\(/gu)].length;
      expect(runtimeImportCalls).toBe(routeModuleWrapped);
    }

    expect(workspace).toContain('const loadAppsManageApi = routeModule(() => import("../../lib/control-api-apps-manage.ts"));');
    expect(workspace).toContain('const loadRunsReadApi = routeModule(() => import("../../lib/control-api-runs-read.ts"));');
    expect(workspace).toContain('const loadRunsManageApi = routeModule(() => import("../../lib/control-api-runs-manage.ts"));');
    expect(workspace).toContain('const loadNotifications = routeModule(() => import("../../lib/notifications.ts"));');

    // clearCaches is synchronous and leaveRemovedApp orders it before navigate("/").
    const clearCachesSlice = between(workspace, "  const clearCaches = () => {", "\n  const refreshNotificationsInBackground");
    expect(clearCachesSlice).toContain("if (workspace) clearLoadedCapsuleListCache(workspace);");
    expect(clearCachesSlice).not.toContain("import(");

    // dismissPlan guards isCurrent() after loadAppsManageApi() and formats chunk errors.
    const dismissSlice = between(workspace, "  const dismissPlan = async (", "\n  const reviewDrift =");
    expect(dismissSlice).toContain("const { dismissCapsulePlan } = await loadAppsManageApi();");
    expect(dismissSlice.indexOf("if (!isCurrent()) return;")).toBeLessThan(
      dismissSlice.indexOf("await dismissCapsulePlan(forApp, runId, { isCurrent });"),
    );
    expect(dismissSlice).toContain("chunkLoadErrorMessage(cause, t) ?? friendlyError(cause, t).message");
    expect(dismissSlice).toContain("refreshNotificationsInBackground(isCurrent);");

    // retry and continueInstall check isCurrent() after loadRunsManageApi(),
    // then pass the same scoped operation through the review gate.
    const retrySlice = between(workspace, "  const retry = (", "\n  // Continuing an install");
    expect(retrySlice).toContain("const { planCapsule } = await loadRunsManageApi();");
    expect(retrySlice).toContain('reviewExecution("plan", capsuleId(), isCurrent');
    expect(retrySlice).toContain("planCapsule(capsuleId(), { isCurrent, approvalHeader })");
    const continueSlice = between(workspace, "  const continueInstall = () =>", "\n  // Continue the existing version");
    expect(continueSlice).toContain("const { planCapsule } = await loadRunsManageApi();");
    expect(continueSlice).toContain('reviewExecution("plan", capsuleId(), isCurrent');
    expect(continueSlice).toContain("planCapsule(capsuleId(), { isCurrent, approvalHeader })");
    expect(continueSlice).toContain("navigate(installAttemptHref(attempt));");
  });

  test("inlined reinstallHref and reAdoptionRevision helpers in AppManagePage/AppManageWorkspace match library implementations 100%", () => {
    const page = read("views/app/AppManagePage.tsx");
    const workspace = read("views/app/AppManageWorkspace.tsx");
    const reinstallSlice = between(
      page,
      "function isCanonicalRepoDirPath(",
      "\n/**\n * True when the app's view needs",
    );
    const reAdoptionSlice = between(
      workspace,
      "/** The server binds this optional locator to the latest failed revision Plan. */",
      "\nconst RevisionRunnerReview =",
    );
    const { reAdoptionRevisionFromApp, reAdoptionRevisionFromError, reinstallHref } = new Function(
      "ControlApiError",
      `${transpile(`${reinstallSlice}\n${reAdoptionSlice}`)}; return { reAdoptionRevisionFromApp, reAdoptionRevisionFromError, reinstallHref };`,
    )(ControlApiError) as {
      reAdoptionRevisionFromApp: typeof libReAdoptionRevisionFromApp;
      reAdoptionRevisionFromError: typeof libReAdoptionRevisionFromError;
      reinstallHref: typeof libReinstallHref;
    };

    // reinstallHref parity across valid, credential-bearing, traversal, and overlong inputs.
    for (const input of [
      {},
      { repositoryUrl: "http://github.com/o/r" },
      { repositoryUrl: "https://user:secret@github.com/o/r?token=1#frag", ref: "main", sourcePath: ".", path: "infra", name: "Demo App" },
      { repositoryUrl: "https://github.com/o/r.git", ref: "v1.2.3", sourcePath: "../bad", path: "./bad", name: "bad\nname" },
      { repositoryUrl: "https://github.com/o/r.git", ref: "x".repeat(513), sourcePath: "apps/web", path: "tofu", name: "n".repeat(97) },
      { repositoryUrl: "https://github.com/o/r.git", sourcePath: "apps/web", path: "module", name: "  Clean Name  " },
    ]) {
      expect(reinstallHref(input)).toBe(libReinstallHref(input));
    }

    // reAdoptionRevisionFromApp parity.
    for (const view of [
      undefined,
      { latestRun: { type: "plan", status: "failed", revisionPlanId: "rp_1" } },
      { latestRun: { type: "plan", status: "succeeded", revisionPlanId: "rp_1" } },
      { latestRun: { type: "apply", status: "failed", revisionPlanId: "rp_1" } },
      { latestRun: { type: "plan", status: "failed", revisionPlanId: "" } },
    ] as unknown as Array<CapsuleAppView | undefined>) {
      expect(reAdoptionRevisionFromApp(view)).toBe(libReAdoptionRevisionFromApp(view));
    }

    // reAdoptionRevisionFromError parity.
    const validBody = {
      nextAction: "failed",
      revisionPlan: {
        id: "rp_1",
        operation: "revision",
        capsuleId: "cap_1",
        sourceId: "src_1",
        sourceSnapshotId: "snap_1",
        phase: "failed",
        revision: { targetRef: "v2" },
      },
    };
    for (const err of [
      new ControlApiError(409, "plan_run_failed", "failed", validBody),
      new ControlApiError(409, "revision_already_current", "current", validBody),
      new ControlApiError(409, "revision_already_current", "current", {
        ...validBody,
        revisionPlan: { ...validBody.revisionPlan, compatibilityReportId: "cr_1" },
      }),
      new ControlApiError(409, "re_adoption_target_changed", "changed", {
        ...validBody,
        nextAction: "review_run",
        revisionPlan: { ...validBody.revisionPlan, phase: "review_ready" },
      }),
      new Error("plain"),
    ]) {
      expect(reAdoptionRevisionFromError(err, "cap_1", "src_1")).toBe(
        libReAdoptionRevisionFromError(err, "cap_1", "src_1"),
      );
    }
  });

  test("app-page.ts isSettled/settledValue hide stale values on errored->refreshing retries and track mutate() reactively", async () => {
    const solid = await loadSolid();
    let resolveRetry!: (value: string) => void;
    let call = 0;

    const harness = solid.createRoot((dispose) => {
      const [resource, { refetch, mutate }] = solid.createResource(async () => {
        call += 1;
        if (call === 1) return "initial";
        if (call === 2) throw new Error("transient refresh error");
        return await new Promise<string>((resolve) => {
          resolveRetry = resolve;
        });
      });
      const observed = solid.createMemo(() => settledValue(resource));
      const settled = solid.createMemo(() => isSettled(resource));
      return { resource, refetch, mutate, observed, settled, dispose };
    });

    try {
      await flushMicrotasks();
      expect(harness.resource.state).toBe("ready");
      expect(harness.settled()).toBe(true);
      expect(harness.observed()).toBe("initial");

      // In-place mutate() propagates reactively without untrack blocking updates.
      harness.mutate("mutated");
      expect(harness.observed()).toBe("mutated");

      // Refresh fails -> errored state clears settled & observed.
      await Promise.resolve(harness.refetch()).catch(() => undefined);
      await flushMicrotasks();
      expect(harness.resource.state).toBe("errored");
      expect(harness.settled()).toBe(false);
      expect(harness.observed()).toBeUndefined();

      // Retry while errored -> Solid enters refreshing with error still set.
      // Neither isSettled nor settledValue may flash stale pre-error value!
      const retryPromise = Promise.resolve(harness.refetch()).catch(() => undefined);
      expect(harness.resource.state).toBe("refreshing");
      expect(Boolean(harness.resource.error)).toBe(true);
      expect(harness.settled()).toBe(false);
      expect(harness.observed()).toBeUndefined();

      // Retry succeeds -> fresh value appears cleanly.
      resolveRetry("recovered");
      await retryPromise;
      await flushMicrotasks();
      expect(harness.resource.state).toBe("ready");
      expect(harness.settled()).toBe(true);
      expect(harness.observed()).toBe("recovered");
    } finally {
      harness.dispose();
    }
  });

  test("AppManagePage & AppManageWorkspace Auditor R fixes: #ap-app-title fallback, visibilitychange+online poll, localized revision_unavailable, refreshFailed Retry, and refetchRole button attrs", () => {
    const page = read("views/app/AppManagePage.tsx");
    const workspace = read("views/app/AppManageWorkspace.tsx");

    // 1. Destroyed-app unavailable fragment falls back focus to #ap-app-title.
    expect(workspace).toContain(
      'const heading = document.getElementById(`${APP_PAGE_SECTIONS[section]}-title`) ??\n        document.querySelector<HTMLElement>("[data-testid=app-section-back]") ??\n        document.getElementById("ap-app-title");',
    );

    // The overview shell also owns return focus before the workspace loads.
    expect(page).toContain('document.querySelector<HTMLElement>(`[data-app-section-link="${from}"]`)');
    expect(page).toContain("if (current() && row?.isConnected) row.focus();");
    expect(workspace).toContain("if (!ownsPage() || activeSection() !== section) return;");

    // 2. Working poll adds visibilitychange + online check + !appView.loading + ownsPage().
    const pollSlice = between(
      workspace,
      "// While the server is working on the app",
      "createEffect(\n    on(\n      () => {\n        const view = app();\n        return view ? IN_PROGRESS_STATES.has(view.state)",
    );
    expect(pollSlice).toContain('typeof navigator === "undefined" || navigator.onLine !== false');
    expect(pollSlice).toContain("!appView.loading");
    expect(pollSlice).toContain("ownsPage()");
    expect(pollSlice).toContain('document.addEventListener("visibilitychange", onVisibility)');
    expect(pollSlice).toContain('document.removeEventListener("visibilitychange", onVisibility)');

    // 3. revision_unavailable never throws raw English sentence; JA users see localized Japanese.
    expect(workspace).not.toContain("The installed version is not known yet.");
    expect(workspace).toContain('t("app.incomplete.version")');
    setLocale("ja");
    const jaErr = new ControlApiError(409, "revision_unavailable", t("app.incomplete.version"));
    expect(friendlyError(jaErr, t).message).toBe("バージョンを読み取れませんでした");
    setLocale("en");
    const enErr = new ControlApiError(409, "revision_unavailable", t("app.incomplete.version"));
    expect(friendlyError(enErr, t).message).toBe("Couldn't read its version");

    // 4. app.refreshFailed Toast includes Retry button bound to retryAppReads with busy state.
    const refreshToast = between(page, "<Show when={context.error || appView.error}>", "</Show>");
    expect(refreshToast).toContain('t("app.refreshFailed")');
    expect(refreshToast).toContain('type="button"');
    expect(refreshToast).toContain("busy={retrying() || context.loading || appView.loading}");
    expect(refreshToast).toContain("onClick={() => void retryAppReads()}");
    expect(refreshToast).toContain('t("common.retry")');

    // 5. refetchRole Retry button sets type="button" and busy={role.loading}.
    expect(page).toContain(
      '<Button variant="secondary" type="button" busy={role.loading} onClick={() => void refetchRole()}>{t("common.retry")}</Button>',
    );
  });

  test("working poll effect refetches immediately on visibilitychange when online and idle, and skips while hidden/offline/loading", async () => {
    const solid = await loadSolid();
    const listeners = new Map<string, Set<() => void>>();
    let docHidden = true;
    let online = true;
    let loading = false;
    let owns = true;
    let refetches = 0;

    const fakeDocument = {
      get hidden() {
        return docHidden;
      },
      addEventListener(event: string, fn: () => void) {
        let set = listeners.get(event);
        if (!set) listeners.set(event, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(event: string, fn: () => void) {
        listeners.get(event)?.delete(fn);
      },
      dispatchVisibility() {
        for (const fn of listeners.get("visibilitychange") ?? []) fn();
      },
    };

    const workspace = read("views/app/AppManageWorkspace.tsx");
    const pollSlice = between(
      workspace,
      "  createEffect(() => {\n    const view = app();\n    if (!view || typeof document === \"undefined\") return;",
      "\n  createEffect(\n    on(",
    );

    let dispose!: () => void;
    const harness = solid.createRoot((cleanup) => {
      dispose = cleanup;
      const [app, setApp] = solid.createSignal<{
        state: string;
        progress: { revisionPreparing: boolean; run?: unknown };
        uninstall: { scheduled?: { phase: string } };
      }>({
        state: "updating",
        progress: { revisionPreparing: false },
        uninstall: {},
      });
      new Function(
        "createEffect",
        "onCleanup",
        "app",
        "IN_PROGRESS_STATES",
        "appView",
        "ownsPage",
        "refetchApp",
        "document",
        "navigator",
        transpile(pollSlice),
      )(
        solid.createEffect,
        solid.onCleanup,
        app,
        new Set(["installing", "updating", "uninstalling"]),
        { get loading() { return loading; } },
        () => owns,
        () => { refetches += 1; },
        fakeDocument,
        { get onLine() { return online; } },
      );
      return { setApp };
    });

    try {
      // Returning to tab while hidden does nothing.
      fakeDocument.dispatchVisibility();
      expect(refetches).toBe(0);

      // Becoming visible while offline does nothing.
      docHidden = false;
      online = false;
      fakeDocument.dispatchVisibility();
      expect(refetches).toBe(0);

      // Becoming visible while online and idle immediately refetches without waiting 15s!
      online = true;
      fakeDocument.dispatchVisibility();
      expect(refetches).toBe(1);

      // Guard skips while appView.loading is true.
      loading = true;
      fakeDocument.dispatchVisibility();
      expect(refetches).toBe(1);

      // Guard skips when route is no longer owned.
      loading = false;
      owns = false;
      fakeDocument.dispatchVisibility();
      expect(refetches).toBe(1);

      // Stopping work cleans up the visibilitychange listener.
      owns = true;
      harness.setApp({ state: "installed", progress: { revisionPreparing: false }, uninstall: {} });
      expect(listeners.get("visibilitychange")?.size ?? 0).toBe(0);
    } finally {
      dispose();
    }
  });
});

describe("Wave 13C.3 & 13C.4: Synchronous install-handler via zero-dep contract constants & /apps/:id Overview i18n slimming", () => {
  test("contract/app-handoff-constants.ts is zero-dep and ProfileSection imports install-handler synchronously alongside control-api-core.ts", () => {
    const constantsSource = readFileSync(
      resolve(import.meta.dir, "../../../../../contract/app-handoff-constants.ts"),
      "utf8",
    );
    const contractIndex = readFileSync(
      resolve(import.meta.dir, "../../../../../contract/index.ts"),
      "utf8",
    );
    const profile = read("views/account/sections/ProfileSection.tsx");

    // Zero-dep constants module shares exact values with app-handoff.ts and contract root.
    expect(constantsSource).not.toMatch(/^\s*import\s/mu);
    expect(appHandoffConstants.TAKOSUMI_APP_HANDOFF_PUBLIC_PATH).toBe(
      appHandoffContract.TAKOSUMI_APP_HANDOFF_PUBLIC_PATH,
    );
    expect(appHandoffConstants.TAKOSUMI_APP_INSTALL_SCHEME).toBe(
      appHandoffContract.TAKOSUMI_APP_INSTALL_SCHEME,
    );
    expect(appHandoffConstants.TAKOSUMI_APP_INSTALL_HANDLER_TEMPLATE).toBe(
      appHandoffContract.TAKOSUMI_APP_INSTALL_HANDLER_TEMPLATE,
    );
    expect(contractRoot.TAKOSUMI_APP_INSTALL_SCHEME).toBe(
      appHandoffConstants.TAKOSUMI_APP_INSTALL_SCHEME,
    );
    expect(contractRoot.TAKOSUMI_APP_INSTALL_HANDLER_TEMPLATE).toBe(
      appHandoffConstants.TAKOSUMI_APP_INSTALL_HANDLER_TEMPLATE,
    );
    expect(contractIndex).toContain('from "./app-handoff-constants.ts";');

    // ProfileSection keeps synchronous user-activation path for navigator.registerProtocolHandler.
    expect(profile).toContain('from "../../../lib/install-handler.ts";');
    expect(profile).not.toContain('await import("../../../lib/install-handler.ts")');
    expect(profile).not.toContain("INSTALL_HANDLER_STORAGE_KEY");
    expect(profile).toContain("const registerThisDevice = () => {");
    expect(profile).toContain("registerInstallHandler();");
    expect(profile).toContain('import { listPersonalUsagePage } from "../../../lib/control-api-usage.ts";');
    expect(profile).not.toContain('from "../../../lib/control-api.ts"');
  });

  test("SCOPE_SLICES.app drops connections slice and moves the 15 app-only uninstall/link keys into app-manage slice", () => {
    expect(SCOPE_SLICES.app).toEqual(["home", "app-overview"]);
    const movedKeys = [
      "app.links.uninstallImpact",
      "app.uninstall.banner",
      "app.uninstall.bannerAuthorizationBlocked",
      "app.uninstall.bannerBlocked",
      "app.uninstall.bannerConnection",
      "app.uninstall.bannerConnectionRemoved",
      "app.uninstall.bannerDestroying",
      "app.uninstall.bannerDue",
      "app.uninstall.bannerFailed",
      "app.uninstall.connectionRemoved",
      "app.uninstall.connectionUnavailable",
      "app.uninstall.exportExported",
      "app.uninstall.exportExportedLedgerOnly",
      "app.uninstall.exportFailed",
      "app.uninstall.exportSkipped",
    ] as const;
    for (const key of movedKeys) {
      expect(Object.hasOwn(jaAppManage, key)).toBe(true);
      expect(Object.hasOwn(enAppManage, key)).toBe(true);
      expect(Object.hasOwn(jaConnections, key)).toBe(false);
      expect(Object.hasOwn(enConnections, key)).toBe(false);
    }
  });

  test("cold /apps/:id Overview skips app-manage & connections slices until lazy panes load them", async () => {
    let activeLocale: Locale = "ja";
    let dict: PartialDictionary = {};
    const requested: string[] = [];
    const makeLoader = (loc: Locale, slice: string, value: PartialDictionary) => async () => {
      requested.push(`${loc}:${slice}`);
      return value;
    };
    const empty = (loc: Locale, slice: string) => makeLoader(loc, slice, {});
    const loaders: SliceLoaders = {
      ja: {
        public: empty("ja", "public"),
        home: makeLoader("ja", "home", jaHome),
        account: empty("ja", "account"),
        usage: empty("ja", "usage"),
        "commercial-billing": empty("ja", "commercial-billing"),
        "connection-usage": empty("ja", "connection-usage"),
        notifications: empty("ja", "notifications"),
        connections: makeLoader("ja", "connections", jaConnections),
        "run-errors": empty("ja", "run-errors"),
        "error-copy": empty("ja", "error-copy"),
        runs: empty("ja", "runs"),
        "run-review": empty("ja", "run-review"),
        "app-overview": makeLoader("ja", "app-overview", jaAppOverview),
        "app-manage": makeLoader("ja", "app-manage", jaAppManage),
        "app-phone": empty("ja", "app-phone"),
        install: empty("ja", "install"),
      },
      en: {
        public: empty("en", "public"),
        home: makeLoader("en", "home", enHome),
        account: empty("en", "account"),
        usage: empty("en", "usage"),
        "commercial-billing": empty("en", "commercial-billing"),
        "connection-usage": empty("en", "connection-usage"),
        notifications: empty("en", "notifications"),
        connections: makeLoader("en", "connections", enConnections),
        "run-errors": empty("en", "run-errors"),
        "error-copy": empty("en", "error-copy"),
        runs: empty("en", "runs"),
        "run-review": empty("en", "run-review"),
        "app-overview": makeLoader("en", "app-overview", enAppOverview),
        "app-manage": makeLoader("en", "app-manage", enAppManage),
        "app-phone": empty("en", "app-phone"),
        install: empty("en", "install"),
      },
    };
    const loader = createI18nLoader({
      loaders,
      getLocale: () => activeLocale,
      applyLocale: (next, merged) => {
        activeLocale = next;
        dict = merged;
      },
      setLocaleLoadState: () => {},
      getLocation: () => ({ pathname: "/apps/cap_1", search: "" }),
    });

    expect(await loader.initializeI18n()).toBe(true);
    await loader.ensurePageMessages("app-overview");
    expect(requested).toEqual(["ja:home", "ja:app-overview"]);
    expect(dict["app.accessDenied"]).toBe(jaAppOverview["app.accessDenied"]);
    expect(dict["app.uninstall.connectionRemoved"]).toBeUndefined();
    expect(dict["conn.list.error"]).toBeUndefined();

    // Opening a lazy pane that calls ensurePageMessages("app-manage") + ensurePageMessages("connections") downloads them on demand.
    await Promise.all([
      loader.ensurePageMessages("app-manage"),
      loader.ensurePageMessages("connections"),
    ]);
    expect(dict["app.uninstall.connectionRemoved"]).toBe(jaAppManage["app.uninstall.connectionRemoved"]);
    expect(dict["app.uninstall.connectionUnavailable"]).toBe(jaAppManage["app.uninstall.connectionUnavailable"]);
    expect(dict["conn.list.error"]).toBe(jaConnections["conn.list.error"]);

    // Subsequent locale switch atomically switches all loaded slices including app-manage and connections.
    expect(await loader.setLocale("en")).toBe(true);
    expect(requested.filter((id) => id.startsWith("en:")).sort()).toEqual([
      "en:app-manage",
      "en:app-overview",
      "en:connection-usage",
      "en:connections",
      "en:error-copy",
      "en:home",
      "en:run-errors",
    ]);
    expect(dict["app.uninstall.connectionRemoved"]).toBe(enAppManage["app.uninstall.connectionRemoved"]);
    expect(dict["conn.list.error"]).toBe(enConnections["conn.list.error"]);
  });
});
